# Chrome Web Store: listing and Privacy practices (draft for the operator)

## Single purpose
Send the downloads the person chooses in their browser (links, files, video pages, selected links) to **their own DownloadPulse** instance, and show and manage those downloads there (status, pause, resume, remove).

## Permission justifications
- **Host permissions (http/https):** the download buttons shown beside links and video players on the pages the user browses. Fetching a `.torrent`, `.nzb` or indexer file with the user's existing session on the site serving it, to send that file to their DownloadPulse. Reaching the user's own DownloadPulse server or desktop application.
- **storage:** connection details, settings and consent, kept in the browser; and (1.0.19) the history of up to three removed connections (at most 100 downloads each: number, sent time, name and last state, never a link or sign-in), kept on the user's device so it can be shown again when they connect again with the same DownloadPulse account, and never sent anywhere (PRIVACY.md, "What stays in your browser"). (The connection key and, for DownloadPulse on the same computer, the secured connection's key, a non-extractable WebCrypto key, are in the extension's own IndexedDB.)
- **contextMenus:** the "Download with DownloadPulse" item.
- **notifications:** download finished, failed or needs attention (user-switchable for each connected DownloadPulse).
- **alarms:** keeps checking downloads in progress.
- **cookies:** when the user sends a video (and hasn't turned this off), the cookies their browser would send to that video's own address go with it, so their own DownloadPulse can download what they can watch. Only for that send, only that address's cookies, and only over HTTPS or to DownloadPulse on the same computer, where (1.0.16) they go only encrypted over the secured connection paired by comparing numbers in the DownloadPulse window. The same applies to a browser download sent to DownloadPulse (opt-in), under the same Settings switch (1.0.4).
- **Remote code:** none.

## Minimum browser version
Chrome 133 (`minimum_chrome_version` in `src/manifest.mjs`, 1.0.16): the secured connection to DownloadPulse on the same computer uses X25519 in WebCrypto, which Chromium ships from 133.

## Data usage (form answers)
- **Web history:** yes.
  - The address of a link or video page the user explicitly sends, on the user's action, to their own DownloadPulse.
  - When the user turns on sending browser downloads (off by default): each download's file address, the address of the page it was started from and, when the browser was redirected, the first address the download was started at (sent only to a DownloadPulse that said it accepts it, 1.0.17 or later, only to name the file; if that server was since replaced by an older version, the first send after that carries it once, which the older version refuses and doesn't keep, and the download is sent again without it; DownloadPulse doesn't keep it). While the browser's copy is held, the file's address is also kept locally until that download is settled.
  - Kept only on the user's device: the names of the downloads sent from the browser, in a removed connection's history (above); a name may contain text from the download's link.
- **Website content:** yes. A `.torrent`, `.nzb` or `.meta4` file fetched from a page on the user's action.
- **Authentication information:** yes.
  - The DownloadPulse connection key, issued by the user's DownloadPulse and sent back only to it. With DownloadPulse on the same computer (1.0.16), also the secured connection's key, agreed with it by comparing numbers and never sent anywhere.
  - When the user sends a video (unless they've turned it off), their sign-in cookies for that video's address, sent only to their own DownloadPulse, over HTTPS or on the same computer (never plain HTTP; on the same computer only encrypted over the secured connection). DownloadPulse holds them in memory until that download ends. The same for a browser download sent to DownloadPulse, if the user turned that on, under the same switch.
  - What the user types in the extension's sign-in window when a download sent from this browser needs a sign-in (user name, password, a selected private key and its passphrase), sent only to their own DownloadPulse for that download, over HTTPS or encrypted over the secured connection on the same computer (never plain HTTP). Not stored by the extension; DownloadPulse keeps it only in memory, for that download, until the download ends or is removed.
- **Personally identifiable information:** yes. The user's DownloadPulse account display name, which may be a real name or user name, is received from their DownloadPulse, stored in the browser and shown in the extension. It's never sent anywhere.
- **Health, financial, personal communications, location, user activity:** no.
- **Certifications:** not sold to third parties; not used or transferred for purposes unrelated to the single purpose; not used for creditworthiness or lending.
- **Privacy policy URL:** https://github.com/Xipher-Zero/downloadpulse-extension/blob/main/PRIVACY.md
- **Support email / homepage:** `dpsupport@xipherzero.com` (the same address as the Firefox listing and PRIVACY.md); homepage <https://github.com/Xipher-Zero/downloadpulse-extension> until downloadpulse.net has a site.

## Prominent disclosure
Before anything is sent, the extension shows its disclosure page (what is sent, what stays, the policy link), and the user presses **Agree and continue**. The listing description must say the same: links, files and video pages the user chooses go to the user's own DownloadPulse; nothing goes anywhere else.
