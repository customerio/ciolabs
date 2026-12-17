---
'@ciolabs/framecast': minor
---

Require `origin` and only handle messages sent by the target window. The constructor now throws when `origin` is missing instead of falling back to `'*'`, so every instance says which origin it posts to and accepts messages from. Pass `origin: '*'` explicitly for a target with no origin to name, such as a sandboxed iframe. Incoming messages are also dropped unless `event.source` is the target window, whatever the origin setting, so another window that knows the channel name can no longer send broadcasts or function calls.
