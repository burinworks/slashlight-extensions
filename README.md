# Slashlight extensions

Community extensions for [Slashlight](https://github.com/burinworks/slashlight). In Slashlight, type `/store` to browse them. Each one shows what it may access before you install it, installs with ↵, and asks for permission the first time it runs.

## What's inside

Every extension lives in `extensions/<id>/` with its full source. Nothing here is a prebuilt binary: CI builds each extension from the reviewed commit, publishes the zip as a release, and signs an index that the app checks before it trusts anything.

- Index: `https://burinworks.github.io/slashlight-extensions/index.json`, signed with Ed25519 (`index.json.sig`).
- Zips: [Releases](https://github.com/burinworks/slashlight-extensions/releases), one per extension version, tagged `<id>-v<version>`.
- The app refuses a download whose size, SHA-256 or permissions differ from the index.

## Add yours

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT for this repo. Each extension folder may carry its own license file.
