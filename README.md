# Loom bulk download

Bulk download your own Loom videos, with their transcripts, in one command.

```bash
npx github:clipy-recorder/loom-bulk-download
```

Your browser opens, you sign in to Atlassian, and everything you recorded lands in `./loom-library`: an MP4 for each video, its transcript, and a page to browse and search it all offline.

![The offline page: a searchable list of recordings on the left, the video and its clickable transcript on the right](assets/library.png)

It uses the [Loom tools on Atlassian's own MCP server](https://support.atlassian.com/atlassian-ai-gateway/docs/supported-tools/), the supported way for a program to reach your Loom library. It reads no cookies, asks for no password and scrapes no pages.

> **Version 0.1, please start small.** It is tested against a stand-in built from Atlassian's published descriptions, not yet against a large real library. Run it with `--limit 3` first, and [open an issue](https://github.com/clipy-recorder/loom-bulk-download/issues) if something looks off.

## Before you start

- **Node.js 20 or later.**
- **A Loom plan that allows downloads.** [Loom's help page](https://support.atlassian.com/loom/docs/download-your-loom-video/) lists Business, Business + AI, Enterprise, and admins on Education. The free Starter plan can't download, and this tool doesn't get around that.
- **A Loom workspace linked to an Atlassian site.** While signing in, tick that site and Loom.

Leaving Loom? Download before you cancel, because the download right goes with the plan.

## Use it

```bash
npx github:clipy-recorder/loom-bulk-download list          # see what is there, download nothing
npx github:clipy-recorder/loom-bulk-download --limit 3     # try three
npx github:clipy-recorder/loom-bulk-download               # everything
```

| Option | What it does |
| --- | --- |
| `-o, --out <folder>` | Where to save. Default: `./loom-library` |
| `--since`, `--until <date>` | Only recordings made between these days, such as `2026-01-31` |
| `--limit <number>` | Stop after this many |
| `--no-video` | Transcripts and details only |
| `--no-transcript` | Videos only |
| `--site <name>` | Which Atlassian site, if you belong to several |
| `sign-out` | Forget the sign-in on this computer |

Stop it any time with Ctrl-C and run it again: it carries on where it stopped, and tries failed videos once more.

## What you get

```text
loom-library/
  index.html                  browse, play and search everything, offline
  index.csv                   title, date, length, link, file and status of each recording
  share-links.csv             one Loom link per line
  videos/
    2026-11-24 Checkout walkthrough [3f2a…].mp4
    2026-11-24 Checkout walkthrough [3f2a…].vtt     captions with times
    2026-11-24 Checkout walkthrough [3f2a…].txt     the transcript as plain text
    2026-11-24 Checkout walkthrough [3f2a…].json    details, comments and links, as Loom sent them
```

## What it won't do

- **Other people's videos.** It asks for recordings you own, nothing shared with you or visible in the workspace.
- **Get past a limit.** When Loom refuses a download, because of the plan, your role, an admin setting, a video over 20 GB or one that uses Variables, the video is marked in `index.csv` with Loom's reason.
- **Change anything.** It asks Atlassian for read access only and can call four read-only tools. The list is at the top of [`src/loom.js`](src/loom.js).
- **Keep your folders.** Loom's list doesn't say which folder a video is in, so all files land in one place.

Loom's MP4 has your trims, but not its calls to action, chapters or closed captions. The captions come separately in the `.vtt` file.

## Is this allowed?

These are your recordings, reached through an interface Atlassian supports, with your own sign-in and your own permissions. Atlassian's [Acceptable Use Policy](https://www.atlassian.com/legal/acceptable-use-policy) bars scraping, and bars tools that send more requests than a person could. So this tool never touches Loom's private API, handles one video at a time and leaves at least two seconds between calls. Your agreement with Atlassian still applies, and if you use Loom at work, your company may have rules on taking recordings out.

Atlassian is also [working on bulk download](https://jira.atlassian.com/browse/LOOM-168) itself. Once that ships, it may be all you need.

## Privacy

Everything goes straight from Loom to your computer. There is no server in between, no analytics and no tracking. The sign-in is kept in a file in your own user folder, `~/.config/loom-bulk-download` (`%APPDATA%` on Windows), until you run `sign-out`.

<details>
<summary><b>On a server, without a browser</b></summary>

If your admin has turned on API tokens for Atlassian's MCP server, set `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN` and no browser opens. The token needs the `read:loom:agent-interface` scope.

</details>

## Questions

**It says no Atlassian site is open to this sign-in.** Your Loom workspace has to be linked to an Atlassian site, and that site has to be ticked while signing in. An admin can also block outside apps on Atlassian's MCP server.

**How long does it take?** Loom prepares each MP4 on request, so a big library takes a while. It is safe to leave running, and safe to stop.

**Can I turn the videos into notes for an AI agent?** Yes: [video-to-markdown](https://github.com/clipy-recorder/video-to-markdown) turns a video file into Markdown with a timestamped transcript and screenshots of the key moments.

## Who makes this

The team behind [Clipy](https://clipy.online), an AI screen recorder with an [open-source edition](https://github.com/clipy-recorder/clipy). Clipy competes with Loom, so you should know that. This tool works the same wherever your recordings go next. If that is Clipy, its [Loom import](https://clipy.online/migrate-from-loom) takes `share-links.csv` for videos with a public link.

Not affiliated with or endorsed by Atlassian. Loom is a trademark of its owner.

## Contributing

`npm install && npm test`. The tests run against [`test/fake-atlassian.js`](test/fake-atlassian.js), so they need no account. The most useful report is a real answer from Loom that this tool reads wrongly, with names and links removed.

Apache-2.0
