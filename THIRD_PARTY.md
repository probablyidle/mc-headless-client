# Third-party software

MC Headless Client uses the following packages directly:

| Package | License | Source |
| --- | --- | --- |
| bedrock-protocol | MIT | https://github.com/PrismarineJS/bedrock-protocol |
| minecraft-protocol | BSD-3-Clause | https://github.com/PrismarineJS/node-minecraft-protocol |
| mineflayer | MIT | https://github.com/PrismarineJS/mineflayer |
| prismarine-auth | MIT | https://github.com/PrismarineJS/prismarine-auth |
| prismarine-nbt | MIT | https://github.com/PrismarineJS/prismarine-nbt |
| prismarine-registry | MIT | https://github.com/PrismarineJS/prismarine-registry |
| minecraft-data | MIT | https://github.com/PrismarineJS/node-minecraft-data |
| protodef | MIT | https://github.com/ProtoDef-io/node-protodef |

The Bedrock dependency tree also pins prismarine-xbox-services to a specific
upstream commit. It is MIT-licensed:
https://github.com/PrismarineJS/prismarine-xbox-services.

The release does not redistribute Node.js, Python, .NET Framework, or npm
dependencies. The installer fetches the exact dependencies from the lockfiles.
Those packages include their own notices and licenses. The MIT license in
this repository applies to the client source, not to third-party packages.
