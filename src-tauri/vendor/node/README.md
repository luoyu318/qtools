# Node runtime

Qtools bundles the complete Node.js 24.13.0 Windows x64 runtime. Build preparation
downloads the official executable and verifies its pinned SHA-256. End users do
not install Node or download dependencies during plugin installation.

Run `npm run runtime:prepare` before building directly with Cargo. The executable
is generated and excluded from Git. `LICENSE` contains Node and third-party
notices. `SHASUMS256.txt` is the official release checksum list.

Runtime upgrades must update the preparation script, Rust runtime version,
CLI compatibility version and native-module verification together.
