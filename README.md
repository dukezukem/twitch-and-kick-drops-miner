# Twitch and Kick Drops Miner - Rust drops on Twitch and Kick

Mine Twitch drops and claim rewards automatically. Zero dependencies. Runs in Node.js 22 or newer. Works only with the **Rust** game drops.

It finds active Rust drops campaigns for your account, picks a live drops-enabled channel (or a channel from your saved stream list), sends watch requests every 20 seconds (no video is downloaded), listens for drop events, and claims every completed drop.

## Screenshots and video

[![Demo video](docs/screenshots/ui-twitch-tab.png)](docs/media/twitch-drops-demo.mp4)

Click the picture to play the short demo video ([docs/media/twitch-drops-demo.mp4](docs/media/twitch-drops-demo.mp4), 16 seconds, 1.4 MB).

| Twitch tab | Kick tab |
| --- | --- |
| ![Twitch tab](docs/screenshots/ui-twitch-tab.png) | ![Kick tab](docs/screenshots/ui-kick-tab.png) |

| About tab | About: Twitch token help |
| --- | --- |
| ![About tab](docs/screenshots/ui-about-tab.png) | ![How to get a Twitch token](docs/screenshots/ui-about-token.png) |

![Credit: Coded by Baphomet (gumby.net)](docs/screenshots/ui-about-credit.png)

Coded by Baphomet ([gumby.net](https://gumby.net)).

## Download a ready-made program (no Node.js needed)

Get the program for your system from [Releases](https://github.com/dukezukem/twitch-and-kick-drops-miner/releases/latest).
The web page is inside the program. You do not need Node.js or `npm`.

| System | File |
| --- | --- |
| Linux, x64 (most PCs) | [twitch-drops-linux-x64](https://github.com/dukezukem/twitch-and-kick-drops-miner/releases/latest/download/twitch-drops-linux-x64) |
| Linux, ARM64 | [twitch-drops-linux-arm64](https://github.com/dukezukem/twitch-and-kick-drops-miner/releases/latest/download/twitch-drops-linux-arm64) |
| Windows, x64 (most PCs) | [twitch-drops-windows-x64.exe](https://github.com/dukezukem/twitch-and-kick-drops-miner/releases/latest/download/twitch-drops-windows-x64.exe) |
| Windows, ARM64 | [twitch-drops-windows-arm64.exe](https://github.com/dukezukem/twitch-and-kick-drops-miner/releases/latest/download/twitch-drops-windows-arm64.exe) |

On Linux:

```bash
chmod +x twitch-drops-linux-x64
./twitch-drops-linux-x64
```

On Windows, double-click `twitch-drops-windows-x64.exe`. It starts the local web page and opens your browser. Or open a terminal in the download folder and run:

```powershell
.\twitch-drops-windows-x64.exe ui
```

The program uses the same commands and the same config folder as the npm version.
The Windows files are not signed, so Windows may show a SmartScreen warning. Choose "More info" then "Run anyway".

## Install

```bash
npm install -g twitch-drops-miner
# or run without installing:
npx twitch-drops-miner help
```

## Login

`twitch-drops` needs a Twitch user access token. Two ways to get one:

### 1. Device code login (recommended)

1. Create an app at <https://dev.twitch.tv/console/apps>.
   - Client Type: **Public**
   - Redirect URL: `http://localhost:3000` (any valid URL works)
   - Category: **Application Integration**
2. Set the Client ID and run login:

```bash
export TWITCH_CLIENT_ID=your_client_id
twitch-drops login
```

Open the shown link, enter the shown code, and approve. The login is saved to `~/.config/twitch-drops/auth.json` with owner-only permissions.

### 2. Log in with a token

You can save an existing Twitch access token. This needs no Client ID and no browser login:

```bash
twitch-drops login --token=your_access_token
```

Or run `twitch-drops login --token` (with no value) and paste the token into the hidden prompt. `echo your_token | twitch-drops login --token` also works.

If `TWITCH_CLIENT_ID` is not set, plain `twitch-drops login` asks for a token in the hidden prompt.

### 3. Use a token for one command only

```bash
export TWITCH_OAUTH_TOKEN=your_access_token
twitch-drops whoami
```

## Use

`list` shows your Twitch ID, the drops inventory link, and for each campaign a link to its Twitch drops page. When a drop is ready to claim, it also shows the claim page link. `mine` claims such drops for you automatically.

```bash
twitch-drops list          # show your Twitch ID, Rust campaigns, drops, links, and progress
twitch-drops list --json   # same, as JSON (includes url, gameUrl, inventoryUrl)
twitch-drops mine          # mine watch time and auto-claim drops
twitch-drops ui            # open the local web interface
```

### Facepunch drops pages (Twitch and Kick)

`facepunch` reads the Rust drops pages at <https://twitch.facepunch.com/> and <https://kick.facepunch.com/>. It shows the current drop round, its dates, the drops, and the streamer channels for streamer-specific drops. The results are saved in `~/.config/twitch-drops/facepunch.json` (Twitch) and `kick-facepunch.json` (Kick).

When Facepunch publishes a new round or adds a drop, `facepunch` and `mine` report it as NEW. You can add the streamer channels of the round to your saved stream list. Kick has its own stream list:

```bash
twitch-drops facepunch                    # check twitch.facepunch.com
twitch-drops facepunch --json             # same, as JSON
twitch-drops facepunch --add-streamers    # check and add its streamer channels to the stream list
twitch-drops facepunch --kick             # check kick.facepunch.com
twitch-drops facepunch --kick --add-streamers  # add its streamer channels to the Kick stream list
```

In the web interface, the **Rust drops news** card on the Twitch tab shows the Twitch round, and the card on the Kick tab shows the Kick round. Each card has an **Add streamer channels to list** button. General drops work on any Rust drops stream, so no streamer list is needed for them.

Streamer channels that you add with **Add streamer channels to list** are removed from the list again when their drops are finished. On Twitch, a channel leaves the list when all its streamer drops are claimed by the miner. On both tabs, a channel leaves the list when the round ends, a new round starts, or the streamer is no longer part of the round. Channels that you add by hand stay in the list.

Kick drops need a Steam account and a Kick account linked at <https://kick.facepunch.com/connect>. This tool does not mine Kick watch time; the Kick tab and the Kick stream list are for reference.

### Stream list

You can save a list of Twitch channels to watch. You can add and delete channels in the web interface, or in the terminal:

```bash
twitch-drops streams                    # show the list
twitch-drops streams add streamer_one   # add a channel (name or full Twitch link)
twitch-drops streams remove streamer_one  # delete a channel
twitch-drops streams --kick add streamer_one  # add a channel to the Kick stream list
```

The Twitch list is saved in `~/.config/twitch-drops/streams.json`. The Kick list is saved in `kick-streams.json` in the same folder. Streamer channels added from a Facepunch round are marked and removed again when their drops are done. When the list is not empty, `mine` watches only the channels in the list, and only when a live channel matches an active Rust drops campaign. When the list is empty, `mine` picks any live Rust drops channel.

`mine` options:

| Option | Meaning |
| --- | --- |
| `--interval=<seconds>` | Seconds between watch requests. Default 20. |
| `--priority=ending-soonest` | Mine the campaign that ends first. Default. |
| `--priority=lowest-remaining` | Mine the campaign with the least watch time left. |
| `--no-pubsub` | Turn off live drop events. Auto claim still works. |
| `--debug` | Show debug logs. |

```bash
twitch-drops mine --priority=lowest-remaining --debug
```

## Web interface

```bash
twitch-drops ui
```

This starts a local web page at <http://127.0.0.1:4173/> and opens it in your browser. In the page you can:

- Log in with the browser device code flow (needs `TWITCH_CLIENT_ID`) or paste an access token.
- See your account name and Twitch ID.
- See all Rust drops campaigns, drops, and progress bars.
- Use the **Twitch** tab and the **Kick** tab. The Twitch tab has the login, mining, Twitch drops news from twitch.facepunch.com, and the Twitch stream list. The Kick tab has the Kick drops news from kick.facepunch.com and the Kick stream list.
- Check for new drops on both Facepunch pages, and add the round's streamer channels to the stream list with one button.
- Add channels to the Twitch or Kick stream list and delete them from the list. Mining uses only the channels in the Twitch list when it is not empty, also for a mining run that is already active.
- Open the campaign drops page, the live drops streams for the game, the drops inventory, and the claim page in new browser tabs.
- Start and stop mining, and read the live log.

The page is served only on your own computer. Options:

| Option | Meaning |
| --- | --- |
| `--port=<number>` | Port to use. Default 4173. |
| `--host=<address>` | Address to bind. Default 127.0.0.1. |
| `--no-open` | Do not open the browser. |

## What it does

1. Loads your drops inventory and all active and upcoming Rust campaigns.
2. Picks an active, eligible campaign: first with an ending-soonest or lowest-remaining rule.
3. Finds a live channel for that campaign. If your stream list is not empty, it checks only the channels in your list. If the list is empty, it checks the campaign's allow list and then live drops-enabled streams of the campaign's game.
4. Every 20 seconds it requests the stream playlist and sends HEAD requests for the stream chunks. Twitch counts this as watch time. No video is downloaded.
5. Listens to Twitch PubSub `user-drop-events` for progress and claim events.
6. Claims every completed drop and repeats until all drops are done.

When a channel goes offline, the campaign ends, or nothing is left to earn, it picks the next campaign.

## Library use

```js
import { Miner, resolveAuth } from 'twitch-drops-miner';

const auth = await resolveAuth();
const miner = new Miner({
  auth,
  priority: 'ending-soonest',
  log: (level, message) => console.log(level, message),
});

miner.on('watching', (channel) => console.log('Now watching:', channel?.login ?? 'nothing'));
miner.on('progress', (drop) => console.log(`${drop.name}: ${drop.currentMinutes}/${drop.requiredMinutes}`));
miner.on('claimed', (drop) => console.log('Claimed:', drop.name));

await miner.start(); // runs until miner.stop() or Ctrl+C
```

## Notes

- This tool uses Twitch's private GraphQL API and drops endpoints. They are not stable. Twitch can change them at any time.
- Automating watch time can be against Twitch's Terms of Service. Use your own account at your own risk.
- The token is stored locally in `~/.config/twitch-drops/auth.json`, the stream lists in `streams.json` (Twitch) and `kick-streams.json` (Kick), and the last Facepunch drop checks in `facepunch.json` and `kick-facepunch.json` in the same folder. To use another folder, set `TWITCH_DROPS_CONFIG_DIR`.
- Only Rust campaigns (`game.slug` or `game.name` is `Rust`) are shown and mined. Other games are ignored.
- If the token expires and a refresh token exists, it is refreshed automatically.
- Drop events come from `wss://pubsub-edge.twitch.tv/v1`. Without them, progress is checked every 60 seconds.

## Build the standalone programs

The release files are made with Node.js SEA (single executable application):

```bash
npm install            # installs the build tools only
npm run build          # builds Linux and Windows files into build/
node scripts/build-sea.mjs win-x64   # or build one target
```

Targets: `linux-x64`, `linux-arm64`, `win-x64`, `win-arm64`.
The script downloads the official Node.js binary for each target, bundles the code with esbuild, and puts the code and `src/ui.html` into the binary with postject.
`build/SHA256SUMS.txt` has the checksums. The program itself still has no runtime dependencies.
The macOS files are not built because they need a code signature from a Mac.

## Development

```bash
npm run check   # syntax check of the entry points
npm pack --dry-run
```

## Publish to npm

```bash
npm login
npm publish
```

Change the `name` in `package.json` if the name is already taken on the npm registry.

## License

MIT
