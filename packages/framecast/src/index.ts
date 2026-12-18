import { nanoid } from 'nanoid';
import { atom, WritableAtom, onMount } from 'nanostores';
import superjson from 'superjson';

export { WritableAtom } from 'nanostores';

/**
 * Config for the framecast
 */
export type FramecastConfig = {
  /**
   * The origin of the target window. Outgoing messages are only delivered
   * to it and incoming messages are only accepted from it. Pass `'*'` only
   * when the target has no origin to name, such as a sandboxed iframe.
   */
  origin: string;
  channel: string | null;
  self: Window | null;
  functionTimeoutMs: number;
  supportEvaluate: boolean;
  allowErrorProps?: string[];
};

/**
 * Listener for broadcasts
 */
export type BroadcastEventListener = (this: Framecast, message: any) => void;

/**
 * Listener for function calls
 */
export type FunctionEventListener = (this: Framecast, ...args: any[]) => Promise<any>;

/**
 * Map of the event keys and their listeners in a Set
 */
type ListenerMap = {
  broadcast: Set<BroadcastEventListener>;
  [event: `function:${string}`]: Set<FunctionEventListener>;
};

export class Framecast {
  /**
   * The element we are communicating with. Nulled by destroy() so a
   * detached iframe window can be garbage collected.
   */
  private target: Window | null;

  /**
   * Config for the framecast.
   */
  private config: FramecastConfig = {
    origin: '',
    channel: null,
    self: null,
    functionTimeoutMs: 10_000,
    supportEvaluate: false,
  };

  /**
   * Listeners for messages and function calls
   */
  private listeners: ListenerMap = { broadcast: new Set() };

  /**
   * Map of pending function calls
   */
  private pendingFunctionCalls: Map<string, { timeout: number; resolve: Function; reject: Function }> = new Map();

  /**
   * The bound message handler, kept so the window listener added in the
   * constructor can be removed again in destroy(). Binding inline in
   * add/removeEventListener creates a new function each time, so the
   * listener would never actually be removed.
   */
  private boundHandlePostedMessage = this.handlePostedMessage.bind(this);

  /**
   * When true, broadcast() queues messages instead of posting them.
   * Set by waitForReady({ queueMessages: true }), cleared on
   * handshake success (flush), timeout (discard), or clearQueue().
   */
  private _queueBroadcasts = false;
  private _broadcastQueue: any[] = [];

  constructor(target: Window, config: Partial<FramecastConfig> & Pick<FramecastConfig, 'origin'>) {
    if (!target) {
      throw new Error(`Framecast must be initialized with a window object`);
    }

    if (typeof config?.origin !== 'string' || config.origin === '') {
      throw new Error(`Framecast must be initialized with the origin of the target window`);
    }

    this.target = target;
    this.config = { ...this.config, ...config };
    this.self.addEventListener('message', this.boundHandlePostedMessage);

    if (this.config.supportEvaluate) {
      this.on('function:evaluate', async (function_: string) => {
        return eval(function_);
      });
    }

    if (this.config.allowErrorProps && this.config.allowErrorProps.length > 0) {
      superjson.allowErrorProps(...this.config.allowErrorProps);
    }
  }

  /**
   * Get the origin of the target
   */
  get origin(): string {
    return this.config.origin;
  }

  /**
   * Get the channel identifier
   */
  get channel(): string {
    return `__framecast${this.config.channel ? `_${this.config.channel}` : ''}`;
  }

  /**
   * Get the current window
   */
  get self(): Window {
    return this.config.self ?? window;
  }

  private postMessage(type: string, message: any) {
    if (this.target == null) {
      return;
    }

    this.target.postMessage(superjson.stringify({ ...message, type, channel: this.channel }), this.origin);
  }

  /**
   * Adds a listener for a given event.
   * @param eventType Event type.
   * @param listener Listener function.
   */
  on(eventType: keyof ListenerMap, listener: Function): void {
    if (!this.listeners[eventType]) {
      this.listeners[eventType] = new Set() as any;
    }

    // only allow one listener per function
    if (eventType.startsWith('function:') && this.listeners[eventType].size > 0) {
      throw new Error(`Listener already exists for ${eventType}`);
    }

    this.listeners[eventType].add(listener as any);
  }

  /**
   * Removes a listener for a given event.
   * @param eventType Event type.
   * @param listener Listener function.
   */
  off(eventType: keyof ListenerMap, listener: Function): void {
    if (this.listeners[eventType]) {
      this.listeners[eventType].delete(listener as any);
    }
  }

  /**
   * Removes the window message listener, rejects pending function calls
   * with a "Framecast destroyed" error, clears all event listeners,
   * discards any queued broadcasts and releases the reference to the
   * target window so a detached iframe window can be garbage collected.
   * postMessage becomes a no-op after destroy. The instance must not be
   * used after calling destroy.
   */
  destroy(): void {
    this.self.removeEventListener('message', this.boundHandlePostedMessage);

    for (const [id, pendingCall] of this.pendingFunctionCalls.entries()) {
      this.clearPendingFunctionCall(id);
      pendingCall.reject(new Error('Framecast destroyed'));
    }

    this.listeners = { broadcast: new Set() };
    this.clearQueue();
    this.target = null;
  }

  /**
   * Sends an message
   *
   * Lifecycle
   * -----
   * self: broadcast() --->
   * target: handlePostedMessage() -> handleBroadcast()
   * @param data Message to send.
   */
  broadcast(data: any): void {
    if (this._queueBroadcasts) {
      this._broadcastQueue.push(data);
      return;
    }
    this.postMessage('broadcast', { data });
  }

  /**
   * Calls a remote function and returns the result
   *
   * If we don't have a response within {this.config.functionTimeoutMs} seconds, we'll throw an error.
   *
   * Lifecycle
   * -----
   * self: call(): Promise --->
   * target: handlePostedMessage() -> handleFunctionCall() --->
   * self: handleFunctionResult() -> resolve/reject the original promise -> clearPendingFunctionCall()
   *
   * @param functionName The name of the function to call.
   * @param args Arguments to pass to the function.
   * @returns The result of the function.
   */
  async call<ReturnValue = any>(functionName: string, ...args: any[]): Promise<ReturnValue> {
    const id = nanoid();

    if (!this.config.functionTimeoutMs) {
      throw new Error(`Framecast.call() requires a config.functionTimeoutMs to be set`);
    }

    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.clearPendingFunctionCall(id);
        reject(new Error(`${functionName} timed out after ${this.config.functionTimeoutMs}ms`));
      }, this.config.functionTimeoutMs);
      this.pendingFunctionCalls.set(id, { timeout, resolve, reject });
      this.postMessage(`function:${functionName}`, { id, args });
    });
  }

  /**
   * Calls a remote function and returns the result and a dispose function.
   *
   * Unlike `call`, this function does not throw an error if the function times out.
   * Instead it is up to the caller to dispose of the function call and handle timeouts.
   *
   * Lifecycle
   * -----
   * self: waitFor() --->
   * target: handlePostedMessage() -> handleFunctionCall() --->
   * self: handleFunctionResult() -> resolve/reject the original promise -> clearPendingFunctionCall()
   *
   * @param functionName The name of the function to call.
   * @param args Arguments to pass to the function.
   * @returns The result of the function and a dispose function.
   */
  waitFor<ReturnValue = any>(
    functionName: string,
    ...args: any[]
  ): { result: Promise<ReturnValue>; dispose: () => void } {
    const id = nanoid();

    const promise = new Promise<ReturnValue>((resolve, reject) => {
      this.pendingFunctionCalls.set(id, { timeout: -1, resolve, reject });
      this.postMessage(`function:${functionName}`, { id, args });
    });

    return {
      result: promise,
      dispose: () => {
        this.clearPendingFunctionCall(id);
      },
    };
  }

  /**
   * Signals that this side of the framecast is ready to receive messages.
   * Call this on the iframe side after setting up all listeners.
   *
   * Registers a `__framecast_ready` function handler so the parent can
   * poll for readiness, and proactively broadcasts a ready message.
   */
  signalReady(): void {
    this.on('function:__framecast_ready', async () => {
      return true;
    });

    this.broadcast({ type: '__framecast_ready' });
  }

  /**
   * Waits for the other side of the framecast to signal readiness.
   * Call this on the parent side before sending messages to the iframe.
   *
   * Polls by calling the `__framecast_ready` function at a regular interval
   * and also listens for a proactive ready broadcast from the iframe.
   * Resolves when either succeeds.
   *
   * @param options.interval Polling interval in ms (default: 50)
   * @param options.timeout Timeout in ms (default: 10000). Set to 0 to wait indefinitely.
   * @param options.queueMessages When true, broadcast() calls made while
   *   waiting are queued and automatically flushed once the handshake
   *   completes successfully. On timeout, queued messages are discarded.
   */
  waitForReady(options?: { interval?: number; timeout?: number; queueMessages?: boolean }): Promise<void> {
    const interval = options?.interval ?? 50;
    const timeout = options?.timeout ?? 10_000;

    if (options?.queueMessages) {
      this._queueBroadcasts = true;
    }

    return new Promise<void>((resolve, reject) => {
      let done = false;

      const onReady = () => {
        if (done) return;
        done = true;
        teardown();
        // Flush queued messages — iframe is ready to receive them.
        const queued = this._broadcastQueue;
        this._broadcastQueue = [];
        this._queueBroadcasts = false;
        for (const data of queued) {
          this.postMessage('broadcast', { data });
        }
        resolve();
      };

      const onTimeout = () => {
        if (done) return;
        done = true;
        teardown();
        // Discard queued messages — iframe isn't ready, they'd be lost.
        this.clearQueue();
        reject(new Error(`waitForReady timed out after ${timeout}ms`));
      };

      const poll = () => {
        if (done) return;
        this.call('__framecast_ready')
          .then(onReady)
          .catch(() => {
            // Expected — iframe hasn't set up its listener yet.
          });
      };

      const broadcastListener = (message: any) => {
        if (message && typeof message === 'object' && message.type === '__framecast_ready') {
          onReady();
        }
      };

      this.on('broadcast', broadcastListener);
      poll();
      const pollTimer = setInterval(poll, interval);
      const timeoutTimer = timeout > 0 ? setTimeout(onTimeout, timeout) : undefined;

      const off = this.off.bind(this);
      const teardown = () => {
        clearInterval(pollTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        off('broadcast', broadcastListener);
      };
    });
  }

  /**
   * Discard any queued broadcasts and disable queuing mode.
   * Call this when tearing down (e.g. unmounting) to prevent stale
   * messages from being flushed to a dead iframe.
   */
  clearQueue(): void {
    this._queueBroadcasts = false;
    this._broadcastQueue = [];
  }

  /**
   * Evaluates the given function in the context of the target window
   * and returns the result.
   *
   * Note: the target window must have the `supportEvaluate` option set to true
   *
   * Pass in additional arguments to the evaluate function by passing them as additional arguments to this function.
   *
   * The arguments must be serializable using JSON.stringify
   */
  async evaluate<ReturnValue = any>(function_: (...args: any[]) => ReturnValue, ...args: any[]): Promise<ReturnValue> {
    const functionString = function_.toString();
    const argsString = args.map(a => JSON.stringify(a)).join(',');
    const calledFunctionString = `(${functionString})(${argsString})`;

    return this.call('evaluate', calledFunctionString);
  }

  /**
   * Creates state that is synced between the two windows
   */
  state<StateType = any>(key: string, initialValue: StateType): WritableAtom<StateType> {
    let isInitialValue = true;
    const $atom = atom<StateType>(initialValue);

    /**
     * Get the initial value from the other window
     */
    this.call<StateType>(`state:get:${key}`)
      .then(value => {
        // if we have received another value already,
        // don't set the initial value
        if (isInitialValue && value !== undefined) {
          $atom.set(value);
        }

        // if we didn't received an initial value but we have one,
        // broadcast it to the other window
        if (value === undefined && initialValue) {
          broadcast({ type: 'state:sync', key, value: value || initialValue });
        }
      })
      .catch(() => {
        // do nothing since we already have the initial value
        // if we are the first to mount, we'll set the value
      });

    onMount($atom, () => {
      /**
       * Listen for changes to the state from other windows
       */
      function receiveValue(message: unknown) {
        if (!isStateSyncMessage(message)) {
          return;
        }

        if (message.key !== key) {
          return;
        }

        isInitialValue = false;
        $atom.set(message.value);
      }

      /**
       * Provide the initial value to the other window
       */
      async function sendValue() {
        return $atom.get();
      }

      this.on('broadcast', receiveValue);
      this.on(`function:state:get:${key}`, sendValue);

      return () => {
        this.off('broadcast', receiveValue);
        this.off(`function:state:get:${key}`, sendValue);
      };
    });

    const broadcast = this.broadcast.bind(this);
    return {
      ...$atom,
      set(value: StateType) {
        isInitialValue = false;
        $atom.set(value);
        broadcast({ type: 'state:sync', key, value });
      },
    };
  }

  /**
   * Handles the raw messages posted to the window
   * @param event The event that was posted to the window
   */
  private async handlePostedMessage(event: MessageEvent) {
    try {
      if (event.source !== this.target) {
        // Message was not sent by the target window
        return;
      }

      const data = superjson.parse(event.data) as any;
      if (this.origin !== '*' && event.origin !== this.origin) {
        // Origin did not match target
        return;
      }

      if (this.channel !== data.channel) {
        // Channel did not match target
        return;
      }

      if (data.type === 'broadcast') {
        this.handleBroadcast(data.data);
      } else if (data.type === 'functionResult') {
        this.handleFunctionResult(data);
      } else if (data.type.startsWith('function:')) {
        this.handleFunctionCall(data.type, data.id, data.args);
      } else {
        // Unknown message type
      }
    } catch {
      // could not handle message
    }
  }

  /**
   * Emit a broadcast to the listeners
   * @param data
   */
  private async handleBroadcast(data: any) {
    for (const listener of this.listeners['broadcast'] ?? []) {
      Reflect.apply(listener as Function, this, [data]);
    }
  }

  /**
   * Emit a function call to the listeners and return the result or error
   * @param eventType Event type.
   * @param args Arguments to pass to the listener.
   */
  private async handleFunctionCall(eventType: keyof ListenerMap, id: number, args: any[]) {
    if (!this.listeners[eventType] || this.listeners[eventType].size === 0) {
      this.postMessage('functionResult', {
        id,
        error: new Error(`No listeners for ${eventType}`),
      });
      return;
    }

    try {
      let result;
      for (const listener of this.listeners[eventType] ?? []) {
        result = await (listener as Function).apply(this, args);
      }
      this.postMessage('functionResult', { id, result });
    } catch (error) {
      // `Error calling function, sending back error
      this.postMessage('functionResult', { id, error });
      return;
    }
  }

  /**
   * Recieve a function result and resolve or reject the pending function call
   */
  private async handleFunctionResult(data: { type: 'functionResult'; id: string; result?: any; error?: Error }) {
    const pendingCall = this.pendingFunctionCalls.get(data.id);
    if (pendingCall) {
      // Received function result
      this.clearPendingFunctionCall(data.id);
      if (data.error) {
        pendingCall.reject(data.error);
      } else {
        pendingCall.resolve(data.result);
      }
    } else {
      // Received function result for unknown id
    }
  }

  /**
   * Clears a pending function call
   * @param id The id of the pending function call
   */
  private clearPendingFunctionCall(id: string) {
    const pendingCall = this.pendingFunctionCalls.get(id);
    if (pendingCall) {
      this.pendingFunctionCalls.delete(id);
      clearTimeout(pendingCall.timeout);
    }
  }
}

function isStateSyncMessage(message: any): message is { type: 'state:sync'; key: string; value: any } {
  if (!message) {
    return false;
  }

  if (typeof message !== 'object') {
    return false;
  }

  return 'key' in message && 'value' in message && 'type' in message && message.type === 'state:sync';
}
