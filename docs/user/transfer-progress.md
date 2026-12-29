# Follow uploads and downloads

When a tool reports a transfer to AK Code, the progress strip above the composer shows its direction and progress. Expand the strip to see individual files, the source or destination label, and any estimates the tool provides. To follow transfers in other threads, open **Settings → System → Overview**.

On web and desktop, select the sliders beside the transfer. On mobile, expand the transfer and tap **Transfer display**. You can show or hide the byte count, speed, estimated time remaining and system resources. A missing measurement stays blank until the tool reports it.

Your choices apply to live transfers in this app session. Other devices keep their own settings. Choose **Reset to defaults** to follow the tool’s display preferences again. Changing the display or dismissing progress leaves the transfer running.

The [akcode-progress Rust crate](https://github.com/akshaynexus/akcode-progress) supports these display options starting in version 0.4.0. A tool can also request a compact or expanded view when a transfer starts. You can still open or close the view at any time.
