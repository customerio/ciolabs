# @ciolabs/framecast

> TypeScript cross-frame communication library

## Install

```bash
npm install @ciolabs/framecast
```

## Origin

Every `Framecast` needs the `origin` of the window it talks to. Messages are only posted to that origin, and only messages sent by the target window from that origin are handled. The constructor throws when `origin` is missing.

```ts
const framecast = new Framecast(iframe.contentWindow, { origin: 'https://editor.example.com' });
```

A sandboxed iframe without `allow-same-origin` has no origin to name. Pass `origin: '*'` for those. Messages from any window other than the target are still dropped.

## Broadcasts

Broadcasts allow you to send one-way communications. The `broadcast` event is emitted when a valid broadcast is received.

You can add many listeners to the `broadcast` event.

The only argument contains an object with a deserialized message. All data sent via framecast must be valid JSON.

### Example

**Parent**

```ts
import { Framecast } from '@ciolabs/framecast';

const target = document.querySelector('iframe').contentWindow;
const framecast = new Framecast(target, { origin: 'https://example.com' });

framecast.on('broadcast', (message: any) => {
  console.log(message);
});
```

**Child**

```ts
import { Framecast } from '@ciolabs/framecast';

const target = window.parent;
const framecast = new Framecast(target, { origin: 'https://example.com' });

framecast.broadcast('Hello world');
```

## Functions

Framecast allows you to call functions across frames. The `function:*` event is emitted when the call is made. The returned value of the listener is passed back to the calling frame.

Note, unlike the `broadcast` event, `function:*` events can only have one listener. All data sent via framecast must be valid JSON.

### Creating a function

Create a function by adding a listener for the `function:*` event where `*` is the name of the function. So in the example below the function name is `getElementId` so we name the event `function:getElementId`.

**Child**

```ts
import { Framecast } from '@ciolabs/framecast';

const target = window.parent;
const framecast = new Framecast(target, { origin: 'https://example.com' });

framecast.on('function:getElementId', selector => {
  return document.querySelector(selector).getAttribute('id');
});
```

### Calling a function

To call the function from another frame, we use `call`. Note, that all functions return a promise, even if the handler on the other end is a synchronous function.

**Parent**

```ts
import { Framecast } from '@ciolabs/framecast';

const target = document.querySelector('iframe').contentWindow;
const framecast = new Framecast(target, { origin: 'https://example.com' });

const bodyId = await framecast.call('getElementId', 'body');
```

### Handling errors

You handle errors the exact same way as if the function was in the same frame. Wrap the function call in a try/catch.

```ts
try {
  const bodyId = await framecast.call('getElementId', 'body');
} catch (error) {
  console.log('Something went wrong', error);
}
```

By default Framecast will throw an error if the handler take more than 10 seconds to complete. You can customize this with the `config.functionTimeoutMs` option.

There are times where you don't want a function to timeout for individual calls. You can use `waitFor` to call a function without a timeout. It will return a `result` and `dispose` function. The `dispose` function will remove the listener.

```ts
const { result, dispose } = framecast.waitFor('getElementId', 'body');

console.log(await result);
```

## Shared State

Framecast has support for shared state between the parent and child frames. This is done by using [`nanostores`](http://github.com/nanostores/nanostores).

Each state is an [`atom`](https://github.com/nanostores/nanostores#atoms) and can be subscribed to. When the state is updated in one frame it will be updated in the other frame.

### Creating shared state

You can create a shared state by calling `state` on the framecast instance. The first argument is the name of the state and the second is the initial value.

```ts
const $counter = framecast.state('counter', 0);

$counter.subscribe(value => {
  console.log('counter', value);
});
```

On initial creation the state will be set to the initial value. If the state already exists in the other frame will be synced to the value of the other frame.

**Note: you must subscribe to the state to mount it.**

### Example

In the following example when either the parent or child frame updates the `$counter` the other frame will be updated.

The implmentation is identical in both the parent and child frames.

**Child**

```ts
import { Framecast } from '@ciolabs/framecast';

const framecast = new Framecast(window.parent, { origin: 'https://parent.example.com' });

const $counter = framecast.state('counter', 0);

$counter.subscribe(value => {
  console.log('counter', value);
});

document.querySelector('button').addEventListener('click', () => {
  $counter.set($counter.get() + 1);
});
```

**Parent**

```ts
import { Framecast } from '@ciolabs/framecast';
import { persistentAtom, setPersistentEngine } from '@nanostores/persistent';

const framecast = new Framecast(document.querySelector('iframe').contentWindow, {
  origin: 'https://iframe.example.com',
});

$counter.subscribe(value => {
  console.log('counter', value);
});
```

## Evaluating arbitrary code

Framecast has a built-in function named `evaluate`. This evaluates the given function in the context of the target window.

The framecast instance in the child must opt-in to this feature by setting `config.supportEvaluate` to `true`. Doing so comes with all of the security risks of `eval()` so think carefully before enabling this.

This was inspired by playwright's [evaluate](https://playwright.dev/docs/evaluating) function.

**Child**

```ts
import { Framecast } from '@ciolabs/framecast';

const target = window.parent;
const framecast = new Framecast(target, { origin: 'https://example.com', supportEvaluate: true });
```

**Parent**

```ts
import { Framecast } from '@ciolabs/framecast';

const target = document.querySelector('iframe').contentWindow;
const framecast = new Framecast(target, { origin: 'https://example.com' });

const bodyId = await framecast.evaluate(() => document.querySelector('body').getAttribute('id'));
```

### Passing arguments

You can pass arguments to the function by passing them as additional arguments to `evaluate`. Arguments can be any [Serializable](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON/stringify#description) values.

```ts
import { Framecast } from '@ciolabs/framecast';

const target = document.querySelector('iframe').contentWindow;
const framecast = new Framecast(target, { origin: 'https://example.com' });

const bodyId = await framecast.evaluate(selector => document.querySelector(selector).getAttribute('id'), 'body');
```

## API

```ts
constructor(target: Window, config: FramecastConfig);


// broadcasts
on(type: 'broadcast', listener: (message: any) => void);
off(type: 'broadcast', listener: (message: any) => void);
broadcast(message: any);

// functions
on(type: `function:${string}`, listener: (...args: any[]) => void);
off(type: `function:${string}`, listener: (...args: any[]) => void);
call(type: `function:${string}`, ...args: any[]) => Promise<any>;
waitFor(type: `function:${string}`, ...args: any[]) => { result: Promise<any>, dispose: () => void };


// evaluate
evaluate<ReturnType = any>(fn: (...args: any[]) => ReturnType, ...args: any[]) => Promise<ReturnType>;


type FramecastConfig = {
  origin: string; // required
  channel: string | null;
  self: Window | null;
  functionTimeoutMs: number;
  supportEvaluate: boolean;
};
```

Inspired by [Tabcast](https://github.com/mat-sz/tabcast)
