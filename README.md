# MC Headless Client

An unofficial, lightweight Windows client for Minecraft Java and Bedrock. Connect to a server, read chat and send messages or commands without rendering the game.

Requires Windows 10/11, [Node.js 24 or newer](https://nodejs.org/) and [Python 3.11+ with Tkinter](https://www.python.org/). A Microsoft account with access to the selected edition is required.

## Setup

1. Extract the release ZIP to a folder. Run `Install.cmd` once to install and check both editions.
2. Open `MC Headless Client.exe`.
3. Pick an edition. Click Add account and complete Microsoft sign-in if no account is saved.
4. Select an account, enter a server address and connect.

Bedrock uses port 19132 by default. For Java, leave the port blank to use DNS SRV. For the Crafted Survival hostname only, if normal SRV resolution fails, the custom build can query Google DNS for its public SRV record and use the known Java endpoint. The last server address and port are saved separately for each edition, and the last-used edition is restored on startup.

## Accounts

Launch the client again to open another window. Select a separate account in each window; a saved account cannot be used by two windows at once. Add account signs in without connecting to a Minecraft server. Remove account clears the selected account's encrypted cache. Account names appear after authentication; existing saved logins are kept. Logins are encrypted with Windows DPAPI and stored locally in `%LOCALAPPDATA%\MCHeadlessClient`, outside the installation folder.

## Compatibility

- Bedrock 1.26.70 (protocol 2259)
- Java 26.1 (protocol 775)

Java acknowledges resource-pack requests without downloading or rendering packs. Pack-specific translations may be unavailable; use only where permitted by the server. There are no gameplay macros or automatic reconnect loops.

This custom branch automatically selects RedSMP on Crafted Survival's hostname. Other servers behave normally.

## Tests

The installer runs dependency audits and offline self-tests. To repeat protocol tests after installation:

```cmd
node client.js --self-test
node --test java/route.test.js
cd java
node client.js --self-test
```


## Building the Windows launcher from source

The launcher is a small .NET Framework executable which starts the installed Python UI without a console. It does not bundle Python or Node.js. The release ZIP contains a compiled launcher. To build it yourself, use the .NET Framework C# compiler from PowerShell in this folder:

```powershell
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize+ /win32icon:BedrockLite.ico /reference:System.Windows.Forms.dll '/out:MC Headless Client.exe' launcher.cs
```

## Credits

Built using PrismarineJS libraries and other open-source dependencies. See [THIRD_PARTY.md](THIRD_PARTY.md) for details. Not affiliated with Mojang or Microsoft.
