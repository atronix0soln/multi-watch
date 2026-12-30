# multi-watch

Watch videos together, in sync, with chat and voice chat.

## Start it (host)

**Requirements:** Windows with **Node.js** installed (Node 18+, or Node 22+ for magnet links) and an internet connection for the first-run setup. If Node.js is missing, the launcher opens `nodejs.org` so you can install it. (On macOS/Linux, see [For developers](#for-developers).)

Double-click **`Start Multi-Watch.bat`**. The first run installs everything automatically, and then your browser opens at http://localhost:3000. If something else is already using that address, multi-watch uses the next free one (3001, 3002…) and opens that instead.
Keep the black window open while you watch. Closing it stops multi-watch.

1. For friends who aren't on your Wi-Fi, click **Turn on public link** on the home page. This button only shows on the host PC. A free Cloudflare link is made, which takes about a minute. You can create your room while it starts.
   You can also turn it on later with **Public link** in a room's top bar. **Turn off** (home page, click twice) cuts off anyone using the public link.
2. Enter your name and click **Create a room**.
3. Click **Copy invite** and send the link to your friends; they only need a browser. While the public link is on, the invite uses it. Otherwise it's a same-Wi-Fi link.
   The public link's address is new every time Watchparty starts, so send a fresh invite each time.

## Watching

**Stream from a website** (Media tab): paste a page link or a direct `.m3u8` / `.mpd` / `.mp4` link and click **Find**.
Like the CatCatch extension, Watchparty finds the video streams on the page:
- First a quick scan reads `<video>` tags, page metadata, player configs and embedded players.
- Unless that already found the real video, a **deep scan** follows automatically: the page opens in a hidden copy of the Chrome/Edge already installed on your PC, presses play like a person would, and records the streams the page loads (up to ~30 s). **Scan deeper** runs it on demand.
- **YouTube and Vimeo** links skip all of that: they play in the site's own player for everyone, still in sync. YouTube or Vimeo players embedded in other pages are found too. (Dailymotion's player can only be controlled with a Dailymotion account, so Dailymotion links go through the normal scan.)

Pick a result and click **Play for all**. Everyone then streams the video **straight from the website**, and Watchparty only keeps play, pause, seek and buffering in sync. That keeps the host's connection free and cuts buffering.
Some sites block other pages from loading their videos (hotlink protection, IP-locked links, missing CORS headers). For anyone a site blocks, the player switches by itself to the **host relay**: the host PC fetches the video segment by segment and passes it on, downloading each segment only once however many people use the relay. The People tab shows each person's route (*direct* or *via host*), and the quality button's **Connection** section lets someone force *Always through the host*.
Being relayed isn't permanent. In the background, the player keeps checking whether the site will now let it in. It checks after 30 seconds, then waits a bit longer after each failed check, up to every 5 minutes. As soon as the site works, it moves back to streaming directly. It does this without a pause: the direct copy loads silently first and is swapped in at the same spot. This takes load off the host. (People who chose *Always through the host* stay on the relay.)

**Subtitles from the site**: if the page offers subtitle files (`<track>` tags, player settings, or files the player loads during the deep scan or capture window), they come along when you press **Play for all**. Each person's player turns on the best match by itself (your browser's language, else English, else the first one). Pick another language, or **Off**, from the **CC** button. Off is remembered for the next video. Subtitles built into a stream, and your own `.srt`/`.vtt`/`.ass` files, still work as before.

**Stream a torrent** (Media tab, host PC only): paste a magnet link into its own box and click **Open**. Watchparty lists the torrent's video files; pick one and click **Play for all**. The host's Watchparty joins the torrent and streams the video to everyone while it downloads; seeking jumps the download ahead. The download goes to a temporary folder that's emptied when nobody watches anymore (and at every start). Subtitle files inside the torrent work like site subtitles. (A magnet link pasted into the website box is moved to the torrent box for you.)
- Only stream torrents you're allowed to share. While it plays, the host PC also uploads pieces to other people (capped at 1 MB/s).
- Only the host PC can open magnet links, because it's the one downloading.
- Browsers can't play every file. MP4 and WebM work; MKV usually works if its sound is AAC. If a file plays without sound (AC3/DTS audio), Watchparty says so; pick another file from the torrent if it has one.

**Share your screen** (Media tab, or **Share screen** on the empty player): shows everyone a browser tab, a window or your whole screen. For sound, tick *Share tab audio* (or *Share system audio*) in the box that pops up. One person shares at a time, and the room's video waits, paused, until sharing stops. The person sharing, or the owner, can stop it from the player bar. Screen sharing works from a computer (Chrome, Edge, Firefox) on the host PC or the public (https) link; watching works everywhere. If someone can't connect directly to the person sharing, another viewer passes the picture on automatically.

**History** (fourth tab): everything you watch is remembered on your device, with where you stopped and who you watched with. **Continue for everyone** opens it again for whoever is in the room and starts playing from that spot. Website videos are looked up again on their page, because saved stream links expire. For your own files, you're asked to pick the file again. Pick a video you've watched before and Watchparty offers **Jump to** where you stopped.

**Capture from a window** (host PC only): for pages the scan can't crack. Click **Open** and a real Chrome/Edge window opens on the host PC. Go to the video, close any ads and press play. Every stream the window loads shows up in the Media tab as it happens; pick one to play it for everyone. The window closes by itself after 20 minutes without activity.

**Your own files**: everyone opens their own copy of the same movie (Media tab → Choose video file). Quality can differ per person; only the length has to match, and the People tab shows for each person whether their file matches.

**The player**: the controls sit on the picture and only show while your mouse is over the player. Click the picture to play/pause, double-click for fullscreen.

**On phones and tablets**:
- Tap the picture to show or hide the controls.
- **Double-tap the right side to skip ahead 10 s** for everyone, or the left side to go back 10 s. Keep tapping to skip further (+20, +30…).
- Fullscreen turns Android phones sideways. iPhones can't make a web player fullscreen, so there the player fills the whole screen instead, controls and subtitles included.
- The screen doesn't dim or lock while a video plays. This needs the public link or the host PC; on plain same-Wi-Fi links the phone may still dim.
- Tablets held upright show the player on top and the chat below.
- **Add to Home Screen** (browser menu) gives Watchparty its own icon and opens it without the browser bars. An icon saved from a public link only works until Watchparty restarts, because that link changes.

**Sync**: anyone can play, pause or seek (the owner can restrict this to themselves). Who pressed play, paused or skipped shows up as a line in the chat ("Sam skipped ahead 30 s"). If someone is loading or buffering, the room pauses with "Waiting for Bob…" and everyone resumes together.
- Drift is corrected automatically. If you ever feel out of step, click the **In sync / Sync now** chip in the control bar (or press `S`) to jump straight to the room's position.
- The People tab shows how far each person is from the room while playing, e.g. *in sync* or *0.8 s behind*.

**Quality and volume are yours alone**: the quality button and the volume slider only change things for you. Volume goes from 0 to 200%; above 100% is a boost for quiet videos. The boost isn't available for YouTube or for plain video files streamed directly from a site that doesn't allow it, and the slider stops at 100% there.

**Subtitles**: besides the site's own subtitles, you can load an `.srt`/`.vtt`/`.ass` file, adjust the delay and size, and optionally **Share with room**.

**Owner tools** (People tab): the person who created the room is the owner. The owner can:
- let only themselves control playback
- remove someone
- stop waiting for someone with a slow connection
- hand over ownership
- **lock the room**: nobody new can join, but everyone who has already been in the room can still come back (after a refresh or a dropped connection). The host PC is never locked out. A lock icon next to the room code shows it's locked.

If the owner leaves for more than 30 seconds, whoever has been in the room longest becomes the owner.

**Your name**: click the pencil next to your name in the People tab to change it. Everyone sees the new name, and the volume others set for your voice carries over.

**Chat**: with an emoji picker and replies. To reply to a message, hover it and click the reply arrow (on phones: tap the message, or swipe it to the right). Click a quote to jump to the original message.

**Voice chat**: click the mic button (or press `V`) to talk; click again to mute. In the People tab you can change everyone's voice volume, each person's volume (0–200%, remembered by name), or mute all voices. These settings only affect what you hear. Use headphones so others don't hear the movie through your mic.
- While your mic is on, the People tab shows a level bar for your mic, and next to each person whether they *hear you*.
- If your mic sends nothing but silence (a laptop's mic-mute key, Windows' microphone privacy switch, or a dead default input), Watchparty says so and offers **Try another mic**.
- **Push to talk** (People tab → *How your mic works*): hold `V`, or press and hold the mic button, to talk. The first press asks for the mic; after that your voice only goes out while you hold. *Turn mic off* releases the mic completely.
- **Microphone** (People tab): choose which mic to use. The names appear once you've turned your mic on once. You can switch while talking.
- The mic needs a secure link: it works on the host PC and through the public invite link, but not on plain same-Wi-Fi links (you can still listen there).
- If two people can't connect directly, a third person's browser passes the voice along automatically, and if nobody can, the host PC does (at lower quality). The People tab shows the route: *via Sam*, *relayed by server*.

**Look**: the Postcard UI Kit's slightly cyberpunk style. Watchparty opens in dark mode (neon green). The sun/moon switch in the top bar (or the ☰ menu on phones) changes to the light "newsprint" look, and it remembers your choice. The room page always fits the screen (laptop, tablet or phone, upright or sideways); only the chat scrolls.

Keyboard: `Space`/`K` play/pause · `←`/`→` 10 s · `F` fullscreen · `↑`/`↓` your volume · `M` mute · `V` mic (hold it in push-to-talk) · `S` sync now.

## Limits

- **DRM-protected services** (Netflix, Prime Video, Disney+, Hotstar, Spotify, etc.) can't be streamed, and Watchparty doesn't try to get around DRM. Videos that need you to be logged in on the site usually won't work either.
- Website streams normally go straight from the site to each person. Only people a site blocks are relayed through the host, and for them the host's upload speed is the limit.
- Some local formats (e.g. MKV with HEVC video or AC3 audio) can't be played by browsers. MP4 (H.264/AAC) and WebM work everywhere.
- Rooms live in memory. They disappear when Watchparty is closed, or 10 minutes after everyone leaves.
- There are no accounts or room passwords. Removing someone only blocks the browser tab they were using; they could rejoin by opening the invite link again in a new tab. To keep them out, **lock the room** too.
- The deep scan and the capture window need Chrome, Edge or Brave installed on the host PC.
- History is per device and per browser; it isn't shared between people.
- Screen sharing has no server in the middle: the person sharing sends their screen to each viewer, so it suits small groups (upload is split between viewers).
- Magnet links: no conversion, so files browsers can't play (HEVC, AC3/DTS sound, AVI) stay unplayable. Torrents with no one sharing them can't start (Watchparty gives up after 90 s).

## For developers

`npm install` then `npm start` (Node 18+; magnet links need Node 22+). To change the port in PowerShell, run `$env:PORT=4000; npm start` (`PORT=4000 npm start` on macOS/Linux). If the port is busy, the server tries the next ones up to 3020. `CHROME_PATH` points the deep scan at a specific browser.

```
server/index.js    Express + Socket.IO, routes (/api/resolve also opens magnet links, /t/… torrent files)
server/rooms.js    rooms, authoritative playback clock, buffering wait, kick/owner, capture events,
                   page re-scan loader (continuing a website video from history)
server/voice.js    voice chat signaling, relay route choice, last-resort server audio relay
server/screen.js   screen share state + signaling, relay choice for unreachable viewers
server/torrent.js  magnet links: webtorrent client, /t/ streaming with Range, cleanup, stats
server/vendor/webrtc-none  stand-in for webrtc-polyfill (no native WebRTC module needed in Node)
server/proxy.js    /p/… relay used when direct streaming is blocked: HLS/DASH manifest rewriting, shared segment cache
server/sniffer.js  media finder (static scan + iframes + deep scan), candidate ranking, site subtitles
server/media.js    shared "is this a stream / subtitle?" helpers, subtitle language guess
server/browser.js  headless Chrome/Edge deep scan; network/page instrumentation
server/capture.js  visible capture window on the host PC
server/netguard.js blocks requests to private/local addresses (SSRF), host-PC check
server/tunnel.js   Cloudflare quick tunnel
public/js/         room UI, players (HTML5/hls.js/dash.js; YouTube and Vimeo official players;
                   direct-first with relay fallback), sites.js (YouTube/Vimeo link reader, shared
                   with the server), sync engine, subtitles (SRT/VTT/ASS), icons.js (SVG line icons),
                   voice chat (WebRTC mesh + voice-worklet.js for the server relay), screen.js
                   (screen sharing), history.js (watch history on this device), home.js (landing page
                   and its public-link card)
public/manifest.webmanifest, public/icons/   home-screen app name and icons
public/css/        tokens.css (Postcard UI Kit colours/fonts), postcard.css (kit components), app.css (layout)
```

Voice debugging: `wpVoice.levels()` in the browser console shows incoming levels per person; setting localStorage `wp.debug.blockPeers` to comma-separated names forces those direct links to fail so the relays can be tested.

Screen-share debugging: `wpScreen` is the screen-share client (`.inbound`, `.out`, `.routes`); localStorage `wp.debug.blockScreen` = comma-separated names makes those direct screen links fail, so the relay through another viewer can be tested.

Stream debugging: `wpPlayer` in the console is your current player (`wpPlayer.route` is `direct` or `relay`). Setting localStorage `wp.debug.directFail` to `1` makes the first direct attempt fail, so the automatic relay fallback, and about 30 s later the automatic return to direct, can be tested. `wp.debug.retryFail` = `1` makes every return attempt fail, so you can watch the back-off (`wpPlayer.retryN`, `wpPlayer.nextRetryAt`). `wp.route` = `relay` always uses the relay.
