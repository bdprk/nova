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

## Driving it

`npm run test:workspace` boots a throwaway server and asserts create, save,
search, preview, rename, delete, and the upload drop path over HTTP.
`npm run test:ui` additionally drives the drawer in a real browser.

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
  for `FormData`.
