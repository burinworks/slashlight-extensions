# Contributing an extension

Open a PR that adds one folder, `extensions/<id>/`. A maintainer reviews every line before it ships.

## Folder layout

```
extensions/<id>/
  manifest.json   the Slashlight manifest; its "id" must equal the folder name
  catalog.json    {"version": "1.0.0", "author": "you", "owners": ["your-github-login"], "build": {...}}
  ...source
```

`build` is one of:

- `{"kind": "swiftpm", "product": "<executable product>"}`: a `Package.swift` in the folder. CI runs `swift build -c release --arch arm64 --arch x86_64 --product <product>` and ships `manifest.json` plus that binary. Its `exec` should be `["./<product>"]`.
- `{"kind": "files"}`: scripts (Python, shell, Node…) shipped as they are, without `catalog.json`.

Writing the extension itself: [Writing extensions](https://github.com/burinworks/slashlight/blob/main/docs/writing-extensions.md) and [permissions](https://github.com/burinworks/slashlight/blob/main/docs/extension-permissions.md).

## Check it locally

From a checkout of [burinworks/slashlight](https://github.com/burinworks/slashlight):

```
swift run slashlight-catalog lint <path>/extensions/<id>
swift run slashlight-catalog build <path>/extensions/<id> /tmp/out
swift run slashlight-catalog pack /tmp/out/<id> /tmp/<id>.zip
swift run slashlight-catalog validate /tmp/<id>.zip
```

Copy `/tmp/out/<id>` into `~/Library/Application Support/Slashlight/Extensions/` to try it.

## Rules

- **Updates bump the version.** Any change inside your folder needs a `catalog.json` `version` higher than on `main`.
- **One extension per PR**, and nothing outside its folder.
- **Every permission has a `why`.** The PR comment shows the permission lines and what changed since `main`.
- **Rejected:**
  - compiled or bundled binaries, archives and build folders (`.build`, `.swiftpm`)
  - files over 1 MB or folders over 5 MB
  - remote Swift packages other than `burinworks/slashlight`, binary targets and build plugins
  - obfuscated or minified code
  - telemetry or analytics
  - `network: "any"` without a strong reason
  - line breaks, invisible or direction-changing characters in titles and descriptions
- **Owners:** `owners` in `catalog.json` lists the GitHub logins that may change the extension (1 to 10). A new extension must list the PR author. After that, only a PR opened by someone already in `owners` on `main`, or by a maintainer, can change, rename or remove the folder. That includes editing `owners` itself, so to add a co-owner or hand the extension over, an owner opens that PR. The `Owners` check enforces this. An extension with no `owners` can only be changed by a maintainer.
- **The maintainer approves every merge**, owners' updates included.

What happens next: the `Owners` check confirms who may change the folder, CI builds the extension, posts the permission list, SHA-256 and size on the PR, and after the merge publishes it to `/store`.
