# Jarvis Bridge

Jarvis Bridge is a local Chromium extension for Brave, Chrome and Edge. It lets Jarvis read and operate browser tabs
without enabling a remote debugging port. The sidecar listens on `127.0.0.1:17373`; the extension authenticates with a
random token stored in Jarvis's data folder.

## Install

1. Open Jarvis, then **General → Decision layer → Browser Bridge**.
2. Choose **Copy Bridge Token**.
3. Open `brave://extensions`, `chrome://extensions` or `edge://extensions`.
4. Turn on **Developer mode**, choose **Load unpacked**, and select this folder.
5. Open the Jarvis Bridge popup, paste the token, and choose **Save & Connect**.

The popup should show **Connected**. Jarvis keeps using its local CDP port as a fallback when the extension is not
connected.

## Permissions

- `tabs`: list, switch and close tabs.
- `scripting`: read controls and act on ordinary web pages.
- `storage`: keep the local token and port.
- `alarms`: retry the local connection while the service worker sleeps.
- `<all_urls>`: read and operate pages the user asks Jarvis to use.

The extension never sends page data anywhere. It only communicates with Jarvis on this computer.
