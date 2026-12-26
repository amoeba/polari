<!--
SPDX-FileCopyrightText: 2017 Florian Müllner <fmuellner@gnome.org>
SPDX-FileCopyrightText: 2026 Bryce Mecum
SPDX-License-Identifier: CC-BY-SA-4.0
-->

# Polari (amoeba's fork)

This is a personal fork of [Polari][upstream], GNOME's IRC client. It makes
Polari work well with the [ZNC][znc] bouncer, and fixes some bugs I ran into
along the way. Most of those fixes help without a bouncer, too.

It is not an official GNOME project, and the patches haven't been submitted
upstream. Everything is on the `fork` branch, on top of upstream commit
[`a0877f74`][base] (50.0 plus 20 commits). You're welcome to take whatever is
useful to you.

## What's different

### Using a bouncer

- **Log in with a username and server password** ([`91495f34`][c-login]).
  Upstream always uses your nick as the username, and only asks for a password
  after a login has failed. The connection details now have a field for each,
  so ZNC logins like `user/network` work. The password is saved in the keyring.
- **Don't show replayed messages again** ([`3cf58364`][c-replay]). If ZNC keeps
  its buffers, it sends them again each time you connect. Messages that are
  already in the chat logs are now skipped. Ones you missed still show up, with
  one notification per room instead of one per message.
- **Don't change your nick when connecting** ([`0b32bad8`][c-nick]). Polari
  requested its configured nick after each login. ZNC passes that on to the
  network, which renames you for everyone. Polari now uses the nick that the
  server reports.

### Passwords and connecting

- **Fix a freeze when adding a network** ([`cad0191c`][c-keyring]). In Flatpak,
  two keyring operations at the same time deadlock on the keyring's file lock.
  They now run one after another.
- **Keep server and NickServ passwords apart** ([`9e282a49`][c-passwords]). In
  Flatpak, they overwrote each other, so your server password could end up
  being sent to NickServ. Flatpak users have to enter saved passwords again.
- **Fix reconnecting after a failed connection** ([`91300e20`][c-reconnect]).
  Correcting the connection details or using *Reconnect* did nothing, because
  the account had been set to offline.
- **Ignore fake channel lists** ([`d147a359`][c-list]). To confuse spambots,
  InspIRCd servers send made-up channels to clients that ask for the list right
  after connecting. Polari now detects this and asks again after 65 seconds.

### Chat history

- **Fix chats stuck on a loading spinner** ([`217d37c8`][c-store]). The log
  database could be opened twice while it was being created, leaving it empty
  and unusable. It's now opened once. If that fails, chats still work, but
  history isn't saved.
- **Fix an error on exit** ([`b305c1c9`][c-exit]). It could also keep Polari
  from being asked for passwords while starting up.
- **Save messages received during startup** ([`4817dbd7`][c-queue]). They were
  shown, but never written to the logs.
- **Show new messages when there is little or no history**
  ([`055ee3f3`][c-pending]). An invalid index left the chat empty.

## Known limitations

- ZNC adds only the time to replayed messages, so the same text sent at the
  same time on different days can be hidden. Replay detection also needs ZNC's
  default `[HH:MM:SS]` timestamps.
- Occasionally an old message still shows up again, because telepathy-idle can
  merge two messages when it receives a lot of them at once.
- ZNC's `user@client/network` logins don't work, as telepathy-idle rejects `@`.

## Trying it

All changes are in JavaScript and UI files, so you can use them with the
[Flathub version][flathub] of Polari 50 without building anything:

```sh
git clone https://github.com/amoeba/polari.git
cd polari
flatpak override --user \
  --filesystem="$PWD:ro" \
  --env=G_RESOURCE_OVERLAYS="/org/gnome/Polari/js=$PWD/src:/org/gnome/Polari/ui=$PWD/data/ui" \
  org.gnome.Polari
```

Then restart Polari. To go back to the regular version, run the following. Note
that it removes *all* of your overrides for Polari:

```sh
flatpak override --user --reset org.gnome.Polari
```

## Taking patches

Each change is a single commit, and its message has the details. Most of them
apply to upstream on their own. These need others first:

| Patch | Apply first |
| --- | --- |
| `9e282a49` (separate passwords) | `cad0191c` |
| `217d37c8` (loading spinner) | `b305c1c9` |
| `91300e20` (reconnecting) | `91495f34` |
| `0b32bad8` (nick changes) | `91495f34`, `91300e20` |

If you take the login patch (`91495f34`) and use Flatpak, also take `cad0191c`
and `9e282a49`, so that the server password is stored reliably.

The patches were written with Claude Code and tested in Flatpak against
simulated servers. There are no automated tests, and the replay and nick patches
are new, so expect some rough edges.

If you find a bug, please only report it [upstream][bug-tracker] if it also
happens without these patches. The license is unchanged, see [COPYING](COPYING).

[upstream]: https://gitlab.gnome.org/GNOME/polari
[base]: https://gitlab.gnome.org/GNOME/polari/-/commit/a0877f74
[znc]: https://znc.in
[flathub]: https://flathub.org/apps/org.gnome.Polari
[bug-tracker]: https://gitlab.gnome.org/GNOME/polari/issues
[c-login]: https://github.com/amoeba/polari/commit/91495f34
[c-replay]: https://github.com/amoeba/polari/commit/3cf58364
[c-nick]: https://github.com/amoeba/polari/commit/0b32bad8
[c-keyring]: https://github.com/amoeba/polari/commit/cad0191c
[c-passwords]: https://github.com/amoeba/polari/commit/9e282a49
[c-reconnect]: https://github.com/amoeba/polari/commit/91300e20
[c-list]: https://github.com/amoeba/polari/commit/d147a359
[c-store]: https://github.com/amoeba/polari/commit/217d37c8
[c-exit]: https://github.com/amoeba/polari/commit/b305c1c9
[c-queue]: https://github.com/amoeba/polari/commit/4817dbd7
[c-pending]: https://github.com/amoeba/polari/commit/055ee3f3
