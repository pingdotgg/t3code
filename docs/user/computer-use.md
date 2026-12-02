# Computer Use on macOS

Computer Use is off by default and requires an Apple Silicon build of Y3 Code Desktop that includes the Y3 Computer Use Host. It uses the direct macOS DMG distribution; no Mac App Store install is required. Both Developer ID–signed and ad hoc builds require a protected installation before the Computer Use Host can start, including for permission checks. Developer ID verifies the publisher's signing identity; ad hoc signing checks code integrity without authenticating a publisher.

## Protect the installation

After copying a trusted build to `/Applications/Y3 Code.app`, quit Y3 Code and run this command once. Then launch Y3 Code as your normal user.

```sh
sudo chown -Rh root:wheel "/Applications/Y3 Code.app" &&
  sudo chmod -R go-w "/Applications/Y3 Code.app" &&
  sudo chflags uchg "/Applications/Y3 Code.app"
```

The app and its contents must be root-owned, not group- or world-writable, and free of ACL grants that can modify or replace them. Directly under `/Applications`, the bundle must always have the `uchg` flag, which prevents it from being moved or replaced. You do not need to change ownership or permissions on `/Applications` itself. At other locations, all parent directories must also be protected.

**View** lets Codey or a paired local MCP client inspect one approved window through screenshots and accessibility information. **Control** also allows background button clicks and replacement of an editable field's text, with readback. Y3 Code does not switch focus or fall back to simulated keyboard or mouse input.

## Check permissions

1. Open **Settings → Labs** and turn on **Computer Use** in a supported build.
2. In macOS **System Settings → Privacy & Security**, allow **Y3 Computer Use Host** under **Accessibility** (called **设备控制和数据访问** in some Chinese macOS versions) and **Screen & System Audio Recording** (also called **Screen Recording**). Add `/Applications/Y3 Code.app/Contents/Helpers/Y3 Computer Use Host.app` if needed. Grant permissions to the helper, not to Y3 Code itself.
3. Return to **Settings → Labs** in Y3 Code and select **Refresh permissions**. This only rechecks existing grants. If macOS shows both enabled but Y3 Code still reports them missing, quit and reopen Y3 Code, then refresh again.

## Update Y3 Code without resetting permissions

Before replacing the app from a new DMG, quit Y3 Code and unlock the old app with `sudo chflags nouchg "/Applications/Y3 Code.app"`. Replace it, then repeat the [installation protection command](#protect-the-installation) before reopening. This protects the installation; it does not grant macOS permissions.

The macOS grants belong to **Y3 Computer Use Host**. When only the main app changes and the helper's path and signing identity stay the same, you usually don't need to grant them again. A full DMG replacement can also re-sign the helper, especially with an ad hoc build. After updating, **refresh permissions first**. If both show as granted, leave System Settings alone. If one is missing, remove the stale helper entry for that permission if present, add the installed helper, enable it, then quit and reopen Y3 Code and refresh again. Window approval remains separate.

## Approve a window

In a top-level local Codey session in Y3 Code Desktop, send a new message asking the agent to use Computer Use. In the approval dialog, select the exact window and acknowledge that results may be sent to your model provider. Choose **View** to share screenshots and accessibility information, or explicitly select **Control** to also allow clicks and text replacement. Approve in the dialog rather than replying in chat: steering an active turn revokes its Computer Use access.

For a local MCP client, generate a one-time code in Labs. Configure the client to run `t3 computer-use mcp` over stdio on the same Mac and supply the code via `Y3_COMPUTER_USE_PAIRING_CODE`. Keep the code private and out of command-line flags and saved configuration. Pairing identifies the client; you still approve the window separately. LAN and relay clients cannot pair. Disconnect the client in Labs when you no longer need it.

Select **Stop** to revoke access. Stop stays pending until the helper acknowledges worker shutdown and then exits. **Retry stop** can recheck whether an acknowledging helper has exited. Without that acknowledgment, check that the helper and its worker have quit, then restart Y3 Code. After a confirmed Stop, approve a new request to observe again. If the host unexpectedly exits or stops responding, Y3 Code revokes access and removes external pairings. It does not start a replacement while worker shutdown remains unconfirmed.

## Privacy and limits

Y3 Code redacts Computer Use arguments, accessibility (AX) text, and screenshots from its own tool history and projections. Codey may still save tool payloads in its own native session JSONL files unless session persistence is disabled. External MCP clients and model providers receive tool outputs returned to them, including any screenshots or accessibility text. Use test data and close sensitive windows before approving access.

Computer Use grants window access separately from Shell Full Access. The separate helper is designed to isolate macOS GUI permissions from the shell, but that isolation still needs verification on real devices. Sensitive apps are blocked and Computer Use does not provide clipboard access.

## Troubleshooting

- **Computer Use did not start (`INSTALL_NOT_PROTECTED`):** Follow the protected installation steps above before turning on Computer Use again. macOS permission grants do not override this check.
- **Labs shows Permissions probe only:** This build can check macOS permissions but cannot access windows. Use a trusted release build.
- **Host integrity check failed:** Reinstall from a trusted build. Y3 Code will not load a host with a missing or mismatched integrity manifest.
- **Refresh permissions is disabled:** The local Computer Use host is not connected. Check the host status and installation in Labs before changing macOS grants.
- **The target window isn't listed:** Bring it onto the same visible macOS desktop (Space) as Y3 Code, make sure it isn't minimized, then refresh the window list in the approval dialog. With Stage Manager enabled, put both windows in the same group or temporarily turn it off in **macOS Control Center**, not in Y3 Code. Sensitive apps are intentionally excluded.
- **Stale window:** Reapprove a window that was closed or replaced.
- **Expired or used pairing code:** Generate a new code and restart the MCP client with the new value.
- **Stop is still pending after retrying:** Check that the Computer Use Host and its worker have quit before restarting Y3 Code and using Computer Use again.
