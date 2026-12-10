# Private workspace

The workspace drawer lets a person browse, create, edit, search, preview,
rename, and delete files that the agent can also read and write, all inside the
account’s own workspace.

## Sub-features

- `ws-create` creates an empty file in the current folder and opens it for editing.
- `ws-edit-save` saves typed text and updates the row’s size.
- `ws-search` searches file contents literally in the current folder.
- `ws-preview` renders Markdown as HTML and switches back to source.
- `ws-rename` moves a file without overwriting an existing destination.
- `ws-delete` removes a file or a folder; the drawer confirms, sends
  `recursive=true` for a folder, and the server refuses a non-empty folder when
  recursive is false.
- `ws-upload` drops a file from the composer into `uploads/<date>/` and inserts
  an `@path` token into the composer text; it does not open the drawer.

## How to get to it (user POV)

- Click the `工作区` item in the sidebar nav (desktop or phone drawer).
- Drop a file on the composer to upload it into `uploads/<date>/`; the drawer
  itself opens only from the sidebar.
- The agent reaches the same files with `list_files`, `read_file`,
  `write_file`, `edit_file`, and `search_files`; those are not browser entry
  points, but they share the same containment code.

## Driving it with the CDP harness

Preconditions:

- `run --feature=workspace` has launched a disposable instance and registered
  the `verify` account.
- The drawer starts at the workspace root, which is empty.

- **Open.** Click `[data-drawer="workspace"]`. Wait for `#wsNewName`. The
  breadcrumb starts with `工作区`.
- **Create.** Set `#wsNewName` to `verify.md`, dispatch `input`, click
  `#wsNewFile`. Wait for `#wsFileText`. The editor is empty.
- **Save.** Set `#wsFileText` to `# Verify\n\nproof from the verification
  skill\n`, dispatch `input`, click `#wsFileSave`. Wait for a `.ws-row` whose
  text contains `verify.md`. The row shows `44 B`, not `0 B`.
- **Search.** Set `#wsSearchQuery` to `proof`, click `#wsSearchRun`. Wait for
  `.ws-match`. The result line is `verify.md:3` and the excerpt contains
  `proof from the verification skill`.
- **Preview.** Click `[data-ws-open="verify.md"]`. Wait for `.ws-preview`. The
  `h1` reads `Verify`.
- **Upload.** Dispatch a `drop` event with a `File` named `drop.txt` on
  `#composerBox`. Wait for `#input` to contain `@uploads/<date>/drop.txt`, then
  fetch that workspace path and require the text `drop proof`. The helper
  records the path and text as `upload`.
- **Proof.** The helper captures the drawer with the preview open and writes
  `evidence.json` with `matches`, `previewHeading`, `diskText`, and `upload`.
  `verify.md` is 44 bytes including the trailing newline; `diskText` is
  trimmed, so compare `.trim()` to
  `# Verify\n\nproof from the verification skill`, or compare bytes separately.
  Read the file before the helper deletes its temporary data directory.

## Gotchas

- The workspace is per account under `data/users/<id>/workspace`.
  `HostRegistry.shardConfig` always overrides `workspaceDir`; `NOVA_WORKSPACE`
  only feeds the base config. Do not look in a shared root.
- Search is literal and case-insensitive, and it walks the whole subtree of the
  current folder, not only its direct children. Multi-word search does not mean
  OR.
- A `.md` file opens in preview by default; the `原文` button switches to source.
- The drawer confirms every delete; for a folder it sends `recursive=true`, and
  the API refuses a non-empty folder when recursive is false. There is no
  separate “type the folder name” confirmation.
- A rename refuses an existing destination; assert the name did not change
  rather than retrying.
- The browser drop path uploads the file and inserts an `@path` token into the
  composer; it does not open the drawer. The server returns top-level
  `{path,name,bytes,text}`, and the client must not force a JSON content-type
  for `FormData`; both are covered by the helper and `test:ui`.
- Drawer transitions can drop a second open immediately after a close; wait
  for `#drawerBody` to render the next view.
