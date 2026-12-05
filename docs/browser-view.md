# Browser view

```bash
pgtr ui          # opens http://127.0.0.1:7433/
```

The daemon serves a page on `127.0.0.1:7433` (`PGTR_UI_PORT` moves it). It updates live as
databases start, stop and pause, and shows the same problems as `pgtr doctor` in a banner.

## Databases

A card per database: its state, port, project and image, open connections, and whether time travel
is on. Copy its URL, wake or stop it, jump to its time travel or its images. After a switch to
another image, the card offers **Switch back**.

## Images

Each project's family tree with sizes, last use, and which database serves what. Images with many
children or with restores fold them away; filter by **Served**, **Restored** or **Unused**, or
search by name.

Per image: **Branch**, **Serve on…** a database, and under **⋯**: Reset to its parent, Pin, and
Delete (type the name to confirm). **Find unused** previews what `gc` would remove.

Sizes count blocks that copies share with their parent, so they add up to more than the disk holds.

## Time travel

The centre piece. One timeline across every image the database has served:

- the bands are the restorable stretches, one per image, with a dashed line at each switch;
- the dots are snapshots, the flags are marks.

Click a moment (or a flag, or pick a time), press **Restore**, and a few seconds later the page says
which transaction the new image ends at. **Serve it** switches the database to it; **Switch back**
undoes that. Beside the timeline: your marks (and **Mark now**), the images served before, the
restores made from this database with a **Clean up** for the ones nobody served, and the snapshots.

## Storage and Log

Disk use per project (images, snapshots, WAL disks) and free space; and the daemon's log, live.

## Security

The page can delete data, so:

- it listens on `127.0.0.1` only;
- every API call must carry a token the daemon creates when it starts (only the page has it);
- requests must come with the server's own `Host` and `Origin`, so another website — or a
  DNS-rebinding name — can't call it from your browser;
- it can't be framed by another site (`X-Frame-Options: DENY`).

Actions run as plain requests: a restore takes its few seconds, then the page updates.
