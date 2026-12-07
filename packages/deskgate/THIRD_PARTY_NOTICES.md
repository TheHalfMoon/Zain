# Third-Party Notices (`@thehalfmoon/deskgate`)

## Included MIT Attribution

Portions of `@thehalfmoon/deskgate` (schemas, line-ending preservation, edit-block matching and fuzzy diff UX,
text/binary/image readers, prompt/REPL detection, and process output ring-buffer paging semantics) are
adapted or ported from:

- Upstream repository: `wonderwhy-er/DesktopCommanderMCP`
- Pinned commit: `db3430f23c1fd487f66412e93f7022b8c34ccd6f` (`v0.3.1`, committed `2026-10-24`)
- License: MIT

```text
MIT License

Copyright (c) 2024-2025 Eduard Ruzga and Desktop Commander Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Explicit Exclusions

- `desktop-commander/remote-desktop-commander` (`a6573e866edc1f971977e84606f6e002fb37cd9d`) is
  proprietary (All Rights Reserved) and **EXCLUDED** from Zain.
- `vendor/telemetry-contract` and `src/utils/capture.ts` telemetry/tracking/remote-flag/remote-device
  modules are **EXCLUDED** from Zain (`DG-N11`).
