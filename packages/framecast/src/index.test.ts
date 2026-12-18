import superjson from 'superjson';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

import { Framecast } from './index';

// Mock window interfaces
interface MockWindow {
  postMessage: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

describe('Framecast', () => {
  let mockTargetWindow: MockWindow;
  let mockSelfWindow: MockWindow;
  let framecast: Framecast;
  let messageHandlers: Map<string, Function>;

  // Helper to simulate receiving a message
  const simulateMessage = (type: string, data: any, origin = 'https://example.com', channel = '__framecast') => {
    const messageHandler = messageHandlers.get('message');
    if (messageHandler) {
      const event = {
        data: superjson.stringify({ ...data, type, channel }),
        origin,
        source: mockTargetWindow,
      };
      messageHandler(event);
    }
  };

  beforeEach(() => {
    messageHandlers = new Map();

    // Mock target window (the frame we're communicating with)
    mockTargetWindow = {
      postMessage: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: global.setTimeout,
      clearTimeout: global.clearTimeout,
    };

    // Mock self window (our current frame)
    mockSelfWindow = {
      postMessage: vi.fn(),
      addEventListener: vi.fn((type: string, handler: Function) => {
        messageHandlers.set(type, handler);
      }),
      removeEventListener: vi.fn(),
      setTimeout: global.setTimeout,
      clearTimeout: global.clearTimeout,
    };

    // Mock global window for timeout functions
    vi.stubGlobal('window', mockSelfWindow);

    framecast = new Framecast(mockTargetWindow as any, {
      self: mockSelfWindow as any,
      origin: 'https://example.com',
      functionTimeoutMs: 1000,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('construction', () => {
    it('should throw error when no target window provided', () => {
      expect(() => new Framecast(null as any, { origin: '*' })).toThrow(
        'Framecast must be initialized with a window object'
      );
    });

    it('throws error when no origin is given', () => {
      const message = 'Framecast must be initialized with the origin of the target window';

      expect(() => new (Framecast as any)(mockTargetWindow)).toThrow(message);
      expect(() => new (Framecast as any)(mockTargetWindow, { channel: 'custom' })).toThrow(message);
      expect(() => new Framecast(mockTargetWindow as any, { origin: '' })).toThrow(message);
      expect(() => new Framecast(mockTargetWindow as any, { origin: null as any })).toThrow(message);
    });

    it('should set up message listener on self window', () => {
      expect(mockSelfWindow.addEventListener).toHaveBeenCalledWith('message', expect.any(Function));
    });

    it('should not remove any message listener on construction', () => {
      expect(mockSelfWindow.removeEventListener).not.toHaveBeenCalled();
    });
  });

  describe('destroy', () => {
    type MessageListener = (event: MessageEvent) => void;

    type StubWindow = Window & { messageListeners: Set<MessageListener>; postMessage: ReturnType<typeof vi.fn> };

    function createStubWindow(): StubWindow {
      const messageListeners = new Set<MessageListener>();

      return {
        messageListeners,
        addEventListener(type: string, listener: MessageListener) {
          if (type === 'message') {
            messageListeners.add(listener);
          }
        },
        removeEventListener(type: string, listener: MessageListener) {
          if (type === 'message') {
            messageListeners.delete(listener);
          }
        },
        postMessage: vi.fn(),
      } as unknown as StubWindow;
    }

    it('adds a single message listener to self on construction', () => {
      const self = createStubWindow();
      const target = createStubWindow();

      new Framecast(target, { self, origin: '*' });

      expect(self.messageListeners.size).toBe(1);
    });

    it('removes the message listener added on construction', () => {
      const self = createStubWindow();
      const target = createStubWindow();

      const instance = new Framecast(target, { self, origin: '*' });
      instance.destroy();

      expect(self.messageListeners.size).toBe(0);
    });

    it('does not accumulate window listeners across create/destroy cycles', () => {
      const self = createStubWindow();

      for (let index = 0; index < 5; index++) {
        const instance = new Framecast(createStubWindow(), { self, origin: '*' });
        instance.destroy();
      }

      expect(self.messageListeners.size).toBe(0);
    });

    it('rejects pending function calls and clears their timeouts', async () => {
      const self = createStubWindow();
      const target = createStubWindow();
      const instance = new Framecast(target, {
        self,
        origin: '*',
        functionTimeoutMs: 20,
      });

      const rejected = vi.fn();
      instance.call('anything').catch(rejected);

      instance.destroy();
      await new Promise(resolve => setTimeout(resolve, 60));

      // rejected once by destroy, not a second time by the call timeout
      expect(rejected).toHaveBeenCalledTimes(1);
      expect(rejected).toHaveBeenCalledWith(new Error('Framecast destroyed'));
    });

    it('releases the target window and makes postMessage a no-op', () => {
      const self = createStubWindow();
      const target = createStubWindow();
      const instance = new Framecast(target, { self, origin: '*' });

      instance.destroy();
      instance.broadcast({ hello: 'world' });

      expect(target.postMessage).not.toHaveBeenCalled();
    });

    it('discards queued broadcasts', async () => {
      const self = createStubWindow();
      const target = createStubWindow();
      const instance = new Framecast(target, { self, origin: '*', functionTimeoutMs: 20 });

      const readyPromise = instance.waitForReady({ interval: 10, timeout: 50, queueMessages: true });
      instance.broadcast({ hello: 'queued' });

      instance.destroy();
      await expect(readyPromise).rejects.toThrow();

      const flushed = target.postMessage.mock.calls.filter(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast';
      });
      expect(flushed).toHaveLength(0);
    });
  });

  describe('messages', () => {
    it('parent-> child: broadcast and receive messages', () => {
      const testData = { hello: 'world', count: 42 };
      let receivedData: any;

      // Set up listener
      framecast.on('broadcast', (data: any) => {
        receivedData = data;
      });

      // Simulate receiving a broadcast message
      simulateMessage('broadcast', { data: testData });

      expect(receivedData).toEqual(testData);
    });

    it('child -> parent: broadcast and receive messages', () => {
      const testData = { message: 'from child', timestamp: Date.now() };

      // Send broadcast
      framecast.broadcast(testData);

      // Verify message was sent to target window (object property order may vary)
      expect(mockTargetWindow.postMessage).toHaveBeenCalledWith(
        expect.stringContaining('"type":"broadcast"'),
        'https://example.com'
      );

      // More specific verification
      const call = mockTargetWindow.postMessage.mock.calls[0];
      const parsedMessage = superjson.parse(call[0]) as any;
      expect(parsedMessage.type).toBe('broadcast');
      expect(parsedMessage.channel).toBe('__framecast');
      expect(parsedMessage.data).toEqual(testData);
    });

    it('broadcast and receive messages supports multiple listeners', () => {
      const testData = { test: 'multiple listeners' };
      const receivedData: any[] = [];

      // Set up multiple listeners
      framecast.on('broadcast', (data: any) => {
        receivedData.push({ listener: 1, data });
      });

      framecast.on('broadcast', (data: any) => {
        receivedData.push({ listener: 2, data });
      });

      // Simulate receiving a broadcast message
      simulateMessage('broadcast', { data: testData });

      expect(receivedData).toHaveLength(2);
      expect(receivedData[0]).toEqual({ listener: 1, data: testData });
      expect(receivedData[1]).toEqual({ listener: 2, data: testData });
    });

    it('can turn off listeners', () => {
      const testData = { test: 'turn off listener' };
      let receivedCount = 0;

      const listener = () => {
        receivedCount++;
      };

      // Add listener
      framecast.on('broadcast', listener);

      // Simulate message
      simulateMessage('broadcast', { data: testData });
      expect(receivedCount).toBe(1);

      // Remove listener
      framecast.off('broadcast', listener);

      // Simulate another message
      simulateMessage('broadcast', { data: testData });
      expect(receivedCount).toBe(1); // Should not increase
    });
  });

  describe('security', () => {
    it('prevents messages being received from the wrong origin', () => {
      let receivedData: any;

      framecast.on('broadcast', (data: any) => {
        receivedData = data;
      });

      // Simulate message from wrong origin
      simulateMessage('broadcast', { data: { test: 'wrong origin' } }, 'https://malicious.com');

      expect(receivedData).toBeUndefined();
    });

    it('prevents messages being received from the wrong channel', () => {
      let receivedData: any;

      framecast.on('broadcast', (data: any) => {
        receivedData = data;
      });

      // Simulate message with wrong channel
      simulateMessage('broadcast', { data: { test: 'wrong channel' } }, 'https://example.com', '__different_channel');

      expect(receivedData).toBeUndefined();
    });

    it('prevents messages being received from a window other than the target', () => {
      let receivedData: any;

      framecast.on('broadcast', (data: any) => {
        receivedData = data;
      });

      const messageHandler = messageHandlers.get('message');
      const data = superjson.stringify({ data: { test: 'wrong source' }, type: 'broadcast', channel: '__framecast' });

      messageHandler?.({ data, origin: 'https://example.com', source: { postMessage: vi.fn() } });
      messageHandler?.({ data, origin: 'https://example.com', source: null });
      expect(receivedData).toBeUndefined();

      messageHandler?.({ data, origin: 'https://example.com', source: mockTargetWindow });
      expect(receivedData).toEqual({ test: 'wrong source' });
    });

    it('does not answer function calls from a window other than the target', async () => {
      const listener = vi.fn(async () => 'secret');
      framecast.on('function:getSecret', listener);

      const messageHandler = messageHandlers.get('message');
      const data = superjson.stringify({ id: 'call-1', args: [], type: 'function:getSecret', channel: '__framecast' });

      messageHandler?.({ data, origin: 'https://example.com', source: { postMessage: vi.fn() } });
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(listener).not.toHaveBeenCalled();
      expect(mockTargetWindow.postMessage).not.toHaveBeenCalled();
    });

    it('prevents messages from another window when the origin is a wildcard', () => {
      const wildcardFramecast = new Framecast(mockTargetWindow as any, {
        self: mockSelfWindow as any,
        origin: '*',
      });

      let receivedData: any;
      wildcardFramecast.on('broadcast', (data: any) => {
        receivedData = data;
      });

      const messageHandler = messageHandlers.get('message');
      const data = superjson.stringify({ data: { test: 'wrong source' }, type: 'broadcast', channel: '__framecast' });
      messageHandler?.({ data, origin: 'https://any-origin.com', source: { postMessage: vi.fn() } });

      expect(receivedData).toBeUndefined();
    });

    it('allows wildcard origin', () => {
      // Create framecast with wildcard origin
      const wildcardFramecast = new Framecast(mockTargetWindow as any, {
        self: mockSelfWindow as any,
        origin: '*',
      });

      let receivedData: any;
      wildcardFramecast.on('broadcast', (data: any) => {
        receivedData = data;
      });

      const testData = { test: 'wildcard origin' };

      // Simulate message from any origin
      simulateMessage('broadcast', { data: testData }, 'https://any-origin.com');

      expect(receivedData).toEqual(testData);
    });
  });

  describe('functions', () => {
    it('parent-> child: call a function', async () => {
      const testResult = 'function result';

      // Set up function handler
      framecast.on('function:testFunction', async () => {
        return testResult;
      });

      // Start the function call
      const functionCallPromise = framecast.call('testFunction');

      // Get the call ID from the sent message
      const call = mockTargetWindow.postMessage.mock.calls[0];
      const sentMessage = superjson.parse(call[0]) as any;
      const callId = sentMessage.id;

      // Simulate the function result being received
      simulateMessage('functionResult', { id: callId, result: testResult });

      // Wait for the result
      const result = await functionCallPromise;
      expect(result).toBe(testResult);
    });

    it('parent-> child: call a function with arguments', async () => {
      const testArgs = ['arg1', { key: 'value' }, 42];

      // Call function with arguments
      framecast.call('testWithArgs', ...testArgs);

      // Verify the message was sent with correct arguments
      const call = mockTargetWindow.postMessage.mock.calls[0];
      const parsedMessage = superjson.parse(call[0]) as any;

      expect(parsedMessage.type).toBe('function:testWithArgs');
      expect(parsedMessage.channel).toBe('__framecast');
      expect(parsedMessage.args).toEqual(testArgs);
      expect(parsedMessage.id).toBeDefined();
    });

    it('only supports one function handler', () => {
      // Add first handler
      framecast.on('function:singleHandler', async () => 'first');

      // Adding second handler should throw
      expect(() => {
        framecast.on('function:singleHandler', async () => 'second');
      }).toThrow('Listener already exists for function:singleHandler');
    });

    it('can turn off function handler', () => {
      const handler = async () => 'test';

      // Add handler
      framecast.on('function:removable', handler);

      // Remove handler
      framecast.off('function:removable', handler);

      // Adding same function name should now work
      expect(() => {
        framecast.on('function:removable', async () => 'new handler');
      }).not.toThrow();
    });

    it('times out after configured timeout', async () => {
      const timeoutMs = 100;
      const shortTimeoutFramecast = new Framecast(mockTargetWindow as any, {
        self: mockSelfWindow as any,
        origin: '*',
        functionTimeoutMs: timeoutMs,
      });

      // Call function that will timeout
      const callPromise = shortTimeoutFramecast.call('nonExistentFunction');

      // Wait for timeout
      await expect(callPromise).rejects.toThrow('nonExistentFunction timed out after 100ms');
    });

    it('handles function call errors', async () => {
      const errorMessage = 'Function failed';

      // Start the function call
      const callPromise = framecast.call('errorFunction');

      // Get the call ID from the sent message
      const call = mockTargetWindow.postMessage.mock.calls[0];
      const sentMessage = superjson.parse(call[0]) as any;
      const callId = sentMessage.id;

      // Simulate error response
      simulateMessage('functionResult', {
        id: callId,
        error: new Error(errorMessage),
      });

      await expect(callPromise).rejects.toThrow(errorMessage);
    });

    it('waitFor does not timeout', async () => {
      const { result, dispose } = framecast.waitFor('slowFunction');

      // Get the call ID from the sent message
      const call = mockTargetWindow.postMessage.mock.calls[0];
      const sentMessage = superjson.parse(call[0]) as any;
      const callId = sentMessage.id;

      // Simulate delayed response
      setTimeout(() => {
        simulateMessage('functionResult', {
          id: callId,
          result: 'delayed result',
        });
      }, 10);

      const response = await result;
      expect(response).toBe('delayed result');

      dispose(); // Clean up
    });
  });

  describe('evaluate function', () => {
    it('evaluates function in target context when supported', async () => {
      // Create new mock windows for this test to avoid conflicts
      const newMessageHandlers = new Map();
      const newMockTargetWindow = {
        postMessage: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        setTimeout: global.setTimeout,
        clearTimeout: global.clearTimeout,
      };

      const newMockSelfWindow = {
        postMessage: vi.fn(),
        addEventListener: vi.fn((type: string, handler: Function) => {
          newMessageHandlers.set(type, handler);
        }),
        removeEventListener: vi.fn(),
        setTimeout: global.setTimeout,
        clearTimeout: global.clearTimeout,
      };

      // Create framecast with evaluate support
      const evaluateFramecast = new Framecast(newMockTargetWindow as any, {
        self: newMockSelfWindow as any,
        origin: '*',
        supportEvaluate: true,
      });

      const testFunction = () => 'evaluated result';

      const callPromise = evaluateFramecast.evaluate(testFunction);

      // Get the call ID from the sent message
      const call = newMockTargetWindow.postMessage.mock.calls[0];
      const sentMessage = superjson.parse(call[0]) as any;
      const callId = sentMessage.id;

      // Simulate the evaluate call result
      const messageHandler = newMessageHandlers.get('message');
      if (messageHandler) {
        const event = {
          data: superjson.stringify({
            type: 'functionResult',
            channel: '__framecast',
            id: callId,
            result: 'evaluated result',
          }),
          origin: '*',
          source: newMockTargetWindow,
        };
        messageHandler(event);
      }

      const result = await callPromise;
      expect(result).toBe('evaluated result');
    });

    it('evaluates function with arguments', async () => {
      const testFunction = (a: number, b: number) => a + b;

      framecast.evaluate(testFunction, 5, 3);

      // Verify the call was made with serialized function and arguments
      expect(mockTargetWindow.postMessage).toHaveBeenCalledWith(
        expect.stringContaining('function:evaluate'),
        'https://example.com'
      );
    });
  });

  describe('channels', () => {
    it('uses custom channel when provided', () => {
      const customFramecast = new Framecast(mockTargetWindow as any, {
        self: mockSelfWindow as any,
        origin: '*',
        channel: 'custom',
      });

      customFramecast.broadcast({ test: 'custom channel' });

      // Verify the message was sent with custom channel
      const calls = mockTargetWindow.postMessage.mock.calls;
      const lastCall = calls.at(-1)!;
      const parsedMessage = superjson.parse(lastCall[0]) as any;

      expect(parsedMessage.type).toBe('broadcast');
      expect(parsedMessage.channel).toBe('__framecast_custom');
      expect(parsedMessage.data).toEqual({ test: 'custom channel' });
      expect(lastCall[1]).toBe('*'); // origin
    });

    it('filters messages by channel', () => {
      let receivedData: any;

      framecast.on('broadcast', (data: any) => {
        receivedData = data;
      });

      // Message with different channel should be ignored
      simulateMessage('broadcast', { data: { test: 'different channel' } }, 'https://example.com', '__framecast_other');

      expect(receivedData).toBeUndefined();

      // Message with correct channel should be received
      simulateMessage('broadcast', { data: { test: 'correct channel' } }, 'https://example.com', '__framecast');

      expect(receivedData).toEqual({ test: 'correct channel' });
    });
  });

  describe('error handling', () => {
    it('handles malformed messages gracefully', () => {
      const messageHandler = messageHandlers.get('message');

      // Should not throw on malformed JSON
      expect(() => {
        messageHandler?.({ data: 'invalid json', origin: 'https://example.com' });
      }).not.toThrow();

      // Should not throw on missing properties
      expect(() => {
        messageHandler?.({ data: '{}', origin: 'https://example.com' });
      }).not.toThrow();
    });

    it('handles missing function handlers', () => {
      // Simulate call to non-existent function
      simulateMessage('function:nonExistent', { id: 'test-id', args: [] });

      // Should send error response - verify the last call
      const calls = mockTargetWindow.postMessage.mock.calls;
      const lastCall = calls.at(-1)!;
      const parsedMessage = superjson.parse(lastCall[0]) as any;

      expect(parsedMessage.type).toBe('functionResult');
      expect(parsedMessage.channel).toBe('__framecast');
      expect(parsedMessage.id).toBe('test-id');
      expect(parsedMessage.error.message).toBe('No listeners for function:nonExistent');
    });
  });

  describe('ready handshake', () => {
    it('signalReady registers function handler and broadcasts', () => {
      framecast.signalReady();

      // Should broadcast the ready message
      const calls = mockTargetWindow.postMessage.mock.calls;
      const readyBroadcast = calls.find(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast' && message.data?.type === '__framecast_ready';
      });

      expect(readyBroadcast).toBeDefined();
    });

    it('signalReady responds to __framecast_ready function calls', async () => {
      framecast.signalReady();

      // Simulate a ready check function call
      simulateMessage('function:__framecast_ready', { id: 'ready-check-1', args: [] });

      // Should respond with functionResult
      await vi.waitFor(() => {
        const calls = mockTargetWindow.postMessage.mock.calls;
        const resultCall = calls.find(call => {
          const message = superjson.parse(call[0]) as any;
          return message.type === 'functionResult' && message.id === 'ready-check-1' && message.result === true;
        });
        expect(resultCall).toBeDefined();
      });
    });

    it('waitForReady resolves when it receives a ready broadcast', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 1000 });

      // Simulate the ready broadcast from the iframe
      simulateMessage('broadcast', { data: { type: '__framecast_ready' } });

      await expect(readyPromise).resolves.toBeUndefined();
    });

    it('waitForReady resolves when __framecast_ready function call succeeds', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 1000 });

      // Get the function call that was sent (poll)
      await vi.waitFor(() => {
        const calls = mockTargetWindow.postMessage.mock.calls;
        const readyCall = calls.find(call => {
          const message = superjson.parse(call[0]) as any;
          return message.type === 'function:__framecast_ready';
        });
        expect(readyCall).toBeDefined();
      });

      // Get the call ID and simulate a successful response
      const calls = mockTargetWindow.postMessage.mock.calls;
      const readyCall = calls.find(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'function:__framecast_ready';
      })!;
      const sentMessage = superjson.parse(readyCall[0]) as any;

      simulateMessage('functionResult', { id: sentMessage.id, result: true });

      await expect(readyPromise).resolves.toBeUndefined();
    });

    it('waitForReady times out if no ready signal', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 100 });

      await expect(readyPromise).rejects.toThrow('waitForReady timed out after 100ms');
    });

    it('waitForReady does not timeout when timeout is 0', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 0 });

      // Simulate ready after a short delay
      setTimeout(() => {
        simulateMessage('broadcast', { data: { type: '__framecast_ready' } });
      }, 50);

      await expect(readyPromise).resolves.toBeUndefined();
    });

    it('full handshake: signalReady + waitForReady', async () => {
      // Create a second framecast pair simulating parent <-> iframe
      const iframeMessageHandlers = new Map<string, Function>();
      const mockIframeWindow: MockWindow = {
        postMessage: vi.fn(),
        addEventListener: vi.fn((type: string, handler: Function) => {
          iframeMessageHandlers.set(type, handler);
        }),
        removeEventListener: vi.fn(),
        setTimeout: global.setTimeout,
        clearTimeout: global.clearTimeout,
      };

      // Parent framecast targets iframe window
      const parentFramecast = new Framecast(mockIframeWindow as any, {
        self: mockSelfWindow as any,
        origin: '*',
        functionTimeoutMs: 1000,
      });

      // Iframe framecast targets parent (mockSelfWindow)
      const iframeFramecast = new Framecast(mockSelfWindow as any, {
        self: mockIframeWindow as any,
        origin: '*',
        functionTimeoutMs: 1000,
      });

      // Wire up message forwarding: when parent posts to iframe, deliver it
      mockIframeWindow.postMessage.mockImplementation((data: string, _origin: string) => {
        const handler = iframeMessageHandlers.get('message');
        handler?.({ data, origin: '*', source: mockSelfWindow });
      });

      // Wire up message forwarding: when iframe posts to parent, deliver it
      mockSelfWindow.postMessage.mockImplementation((data: string, _origin: string) => {
        const handler = messageHandlers.get('message');
        handler?.({ data, origin: '*', source: mockIframeWindow });
      });

      // Parent waits for ready
      const readyPromise = parentFramecast.waitForReady({ interval: 10, timeout: 1000 });

      // Iframe signals ready after a short delay
      setTimeout(() => {
        iframeFramecast.signalReady();
      }, 50);

      await expect(readyPromise).resolves.toBeUndefined();
    });
  });

  describe('queueMessages', () => {
    it('queues broadcasts while waiting and flushes on ready', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 1000, queueMessages: true });

      // These broadcasts should be queued, not sent
      framecast.broadcast({ type: 'msg1', data: 'first' });
      framecast.broadcast({ type: 'msg2', data: 'second' });

      // Verify nothing was sent yet (only poll calls, no broadcast messages)
      const broadcastsBefore = mockTargetWindow.postMessage.mock.calls.filter(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast' && message.data?.type !== '__framecast_ready';
      });
      expect(
        broadcastsBefore.filter(c => {
          const m = superjson.parse(c[0]) as any;
          return m.data?.type === 'msg1' || m.data?.type === 'msg2';
        })
      ).toHaveLength(0);

      // Signal ready
      simulateMessage('broadcast', { data: { type: '__framecast_ready' } });
      await readyPromise;

      // Now the queued messages should have been flushed
      const broadcastsAfter = mockTargetWindow.postMessage.mock.calls.filter(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast' && (message.data?.type === 'msg1' || message.data?.type === 'msg2');
      });
      expect(broadcastsAfter).toHaveLength(2);
    });

    it('does not flush queued messages on timeout', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 100, queueMessages: true });

      framecast.broadcast({ type: 'queued', data: 'value' });

      // Wait for timeout
      await expect(readyPromise).rejects.toThrow('waitForReady timed out');

      // Message should NOT have been flushed — iframe isn't ready
      const flushed = mockTargetWindow.postMessage.mock.calls.filter(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast' && message.data?.type === 'queued';
      });
      expect(flushed).toHaveLength(0);
    });

    it('clearQueue discards queued messages', () => {
      framecast.waitForReady({ interval: 10, timeout: 1000, queueMessages: true });

      framecast.broadcast({ type: 'will-discard', data: 'value' });
      framecast.clearQueue();

      // Simulate ready — nothing should flush since queue was cleared
      simulateMessage('broadcast', { data: { type: '__framecast_ready' } });

      const sent = mockTargetWindow.postMessage.mock.calls.filter(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast' && message.data?.type === 'will-discard';
      });
      expect(sent).toHaveLength(0);
    });

    it('broadcasts normally after ready (no more queuing)', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 1000, queueMessages: true });

      simulateMessage('broadcast', { data: { type: '__framecast_ready' } });
      await readyPromise;

      // Clear mock to only track new calls
      mockTargetWindow.postMessage.mockClear();

      // This should go through immediately, not be queued
      framecast.broadcast({ type: 'after-ready', data: 'direct' });

      const sent = mockTargetWindow.postMessage.mock.calls.filter(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast' && message.data?.type === 'after-ready';
      });
      expect(sent).toHaveLength(1);
    });

    it('does not queue when queueMessages is false', async () => {
      const readyPromise = framecast.waitForReady({ interval: 10, timeout: 1000, queueMessages: false });

      framecast.broadcast({ type: 'not-queued', data: 'value' });

      // Should be sent immediately
      const sent = mockTargetWindow.postMessage.mock.calls.filter(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'broadcast' && message.data?.type === 'not-queued';
      });
      expect(sent).toHaveLength(1);

      simulateMessage('broadcast', { data: { type: '__framecast_ready' } });
      await readyPromise;
    });
  });

  describe('state management', () => {
    it('creates state atoms with initial values', () => {
      const initialValue = { count: 0 };
      const $state = framecast.state('testState', initialValue);

      expect($state.get()).toEqual(initialValue);
    });

    it('attempts to sync state with other frame on creation', () => {
      const initialValue = { count: 5 };
      framecast.state('syncState', initialValue);

      // Should have attempted to call state:get function
      const calls = mockTargetWindow.postMessage.mock.calls;
      const stateGetCall = calls.find(call => {
        const message = superjson.parse(call[0]) as any;
        return message.type === 'function:state:get:syncState';
      });

      expect(stateGetCall).toBeDefined();
    });
  });
});
