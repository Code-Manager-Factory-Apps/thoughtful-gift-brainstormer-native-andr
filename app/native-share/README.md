# Native shortlist sharing extension

`index.ts` is the frontend boundary for the Tauri command `share_shortlist`. It sends the printable projection only, so notes and board/profile data never enter the OS share flow. The host command should render that projection to a temporary PDF, present the platform share UI, and resolve `shared` or `cancelled`; it must remove its temporary file after the activity completes.

The host registers this command alongside the existing storage commands. Use Android `ACTION_SEND` with `application/pdf`, iOS/macOS `UIActivityViewController`/`NSSharingService`, and Windows `DataTransferManager` with a PDF storage item. The matching bridge is platform-scoped because Android and iOS require their native activity/controller lifecycle APIs; browser builds never invoke this command. A missing command is surfaced to the caller so the browser print route can take over.
