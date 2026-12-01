# NoName

Run NoName on the T3 Code server's machine. The bridge uses
`http://127.0.0.1:8890` by default. Set `T3_NONAME_URL` in the provider's
Environment settings if NoName listens on a different port.

This plugin uses the ACP bridge introduced by [M3 Code's NoName provider](https://github.com/MiaAI-Lab/m3code/commit/b17c35bc5deafeede19dc0c0e76d57a9532685b7).
Install or build the [M3 Code CLI](https://github.com/MiaAI-Lab/m3code/tree/b04a1049af3a1d33ac37f7da6d01d90894575278)
and put a launcher named `m3code` on the T3 Code server's PATH that delegates
to that fork's `t3` executable. The separate launcher name lets both CLIs
share a PATH. For example, on macOS or Linux, use an executable script named
`m3code` with this content, replacing the path:

```sh
#!/bin/sh
exec /absolute/path/to/m3-code/t3 "$@"
```

Check that `m3code noname-acp` starts the bridge and waits for ACP input.
Press Ctrl-C to stop it, then install and enable the plugin. You can also
copy this manifest to a local plugin directory and set its `command` to the
absolute path to the M3 Code executable before installing it.

Configure models in NoName. The bridge reads those models and sends prompts,
approvals, and answers to the same NoName server.
