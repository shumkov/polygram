# @elevenlabs/client 1.36.1 (vendored)

Files copied byte for byte from the npm tarball
`@elevenlabs/client@1.36.1` (registry shasum
`6802bdffd5b5da9c85165d5ae6937ae5b64c666f`, integrity
`sha512-QevGjhLJ5qeM3pyqOukE+ZHU8bLiD8FkjzY90db0WyQhrjDdPDzddkuV4b+9jLmE7jHoeBwiZT/mjgBDNfZkww==`):

| Here | In the package |
|---|---|
| `lib.iife.js` | `dist/lib.iife.js` (global `ElevenLabsClient`; bundles livekit-client 2.21.0) |
| `worklets/rawAudioProcessor.js` | `worklets/rawAudioProcessor.js` |
| `worklets/audioConcatProcessor.js` | `worklets/audioConcatProcessor.js` |
| `LICENSE` | `LICENSE` (MIT) |

`SHA256SUMS` lists the served files; `tests/talk-vendor.test.js` checks
them and that the worklets register the processor names this bundle loads.

Why vendored: the Mini App shares its origin with Chatwoot and loads no
third-party script at runtime. The page passes `workletPaths` so the SDK
loads these worklets instead of blob: URLs. The SDK's one CDN default
(libsamplerate from jsDelivr) is used only by its WebSocket transport; the
page uses WebRTC, and the page's CSP (`script-src 'self'`) blocks it anyway.
The bundle's `sourceMappingURL` names a map that is not vendored.

Update: pick a release at least two weeks old, `npm pack
@elevenlabs/client@<version>`, compare its shasum with `npm view
@elevenlabs/client@<version> dist.shasum`, copy the same four files into a
new `<version>/` directory, regenerate `SHA256SUMS`, point
`voice-call/web/index.html` (script tag), `voice-call/web/app.js`
(`VENDOR`) and `tests/talk-vendor.test.js` at it, and delete the old
directory.
