# Analyze storage locally or over SSH

Open **Storage Inspector** from the drive icon or Actions in the Mac app. Choose a folder and click **Analyze**. Nothing runs when the inspector is closed. Tree and Treemap share the same measured results. Select a directory to inspect it or run a fresh analysis of that specific subtree. Largest, Find, Types, Duplicates and Volume are separate modes.

The CLI works without a search index:

```sh
fe space tree "$HOME/Downloads" --depth 3
fe space top /srv --type directory --limit 15 --json
fe space find /srv --ext mp4,mov --name export --min-size 100MiB --null
fe space extensions /srv --json
fe space volume /srv --json
fe space duplicates /srv/media --min-size 10MiB --read-budget 128MiB --json
```

**On disk** uses the blocks the filesystem reports. **Logical** uses the apparent size. A sparse file can be much larger logically than on disk. Hard links count their allocation once per scan. Shared CoW extents, filesystem metadata, snapshots, purgeable space and reservations can make the sum differ from volume usage. Duplicate groups report logical duplicate bytes, not space guaranteed to be freed.

Use an explicit root. Defaults include hidden files, exclude local cloud-provider directories and Linux virtual filesystems, stay on the selected device, and never traverse symbolic links. No files are moved, deleted or written by the analysis. The duplicates mode reads regular file contents only on request and within its byte budget. Other modes read directory entries and metadata only.

Each report identifies partial results and exclusions. The entry and time budgets cap the work. The time limit is cooperative; an individual filesystem call can take longer. `--depth` and `--limit` affect display, not totals for measured entries. Very large trees also have an output limit. Choose a smaller root to browse its children in detail.

## Compare measurements

Write reports wherever you want to keep them. There is no automatic snapshot directory or periodic disk scan.

```sh
fe space tree /srv/backups --depth 1 --limit 100 --json > before.json
# Make a second measurement when you want to compare.
fe space tree /srv/backups --depth 1 --limit 100 --json > after.json
fe space compare before.json after.json
```

Comparison reads the reports, not the original files. It requires the same root and scan policy. A child missing from a depth-limited or truncated report is not treated as deleted.

## Linux and remote use

Run the standalone `fe` executable matching the server's architecture. For source builds, see [Build from source](../README.md#build-from-source). Storage commands need no fd, fzf, Spotlight or desktop. Filename indexing and text query features have their own dependencies; use `fe status` to check them. The FSEvents watcher is specific to macOS. Linux installations can run explicit refreshes of chosen indexes.

For remote use, make `fe` available on the remote account's PATH. Configure your existing SSH alias, key and optional jump host in your usual SSH config. Verify the host key as you normally would.

```sh
ssh fileserver 'fe --version'
fe remote fileserver -- space tree /srv --depth 2 --json
fe remote fileserver -- space top /var/log --min-size 25MiB
fe remote fileserver -- indexes --json
fe remote fileserver -- search 'invoice ext:pdf' --index archive --json
```

`fe remote` uses an existing SSH account and accepts storage commands, searches of saved indexes, status and help. Arguments travel separately from the remote shell command. Paths refer to the server, and access is limited by that account's filesystem permissions. It does not transfer files or expose an HTTP service. Do not bind a public port for this workflow.

```sh
fe help --json
fe help search
fe help output
fe help server
fe help remote
fe help space duplicates
```
