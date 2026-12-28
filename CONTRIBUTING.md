# Contributing

Copyright (C) 2026 Wrivy.

Thank you for your interest in improving `wrivy-pdf-engine` (Wrivy PDF Engine).

## 1. Dual Licensing & Contributor License Agreement (CLA)

`wrivy-pdf-engine` is dual-licensed by **Wrivy**: it is available as free open-source software under **GNU AGPL-3.0 (`AGPL-3.0-only`)** (see [LICENSE](LICENSE)) and is also offered under separate commercial licenses from **Wrivy** (see [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md)).

To keep dual licensing legally sound, every external contribution requires a signed Contributor License Agreement (CLA) with **Wrivy** before it can be merged:

- **You retain copyright**: You keep copyright ownership of your original contributions;
- **License grant to Wrivy**: You grant **Wrivy** a perpetual, worldwide, non-exclusive, royalty-free, irrevocable copyright and patent license to use, modify, distribute, and sublicense/relicense your contribution under any license terms, including both `AGPL-3.0-only` and commercial licenses;
- **Originality & third-party code**: You confirm that you have the legal right to submit the contribution and that no unapproved third-party code is included. Any permissive third-party material must be approved beforehand and documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

When you open your first Pull Request, maintainers will guide you through signing the CLA; contributions without a signed CLA cannot be merged. For CLA requests or licensing questions, contact **Wrivy** at `support@wrivy.com`.

## 2. Pre-Submission Checks

Before opening a Pull Request, please run the full test suite and TypeScript type checks locally:

```sh
npm ci
npm test
npm run typecheck
```
