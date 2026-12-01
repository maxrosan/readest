# Readest Cloud on EasyPanel

This folder has the settings for a private Readest Cloud hosted on EasyPanel.
**Don't add real books yet.** Backups with small test files are valid, but no
restore has been made yet. The full stack has only been tested with fake data
and the official web image. The plan and the test results are in
`openspec/changes/host-readest-cloud`.

| File | Purpose |
|---|---|
| `compose.yaml` | All the services. Only `edge` is public, and no ports are published. |
| `edge/default.conf` | Public routes, blocked routes and limits |
| `edge/pages/` | Public pages that Google requires to publish the backup app |
| `storage/` | Scripts that start the storage and limit the app's key |
| `.env.example` | The required settings, without secrets |
| `generate-secrets.mjs` | Creates `.env` with new secrets |
| `account.mjs` | Creates accounts and changes passwords |
| `authorize-drive.mjs` | Lets backups use Google Drive |
| `backup/` | Encrypted daily backups |
| `restore.compose.yaml` | Restores a backup to new, empty volumes |
| `restore-app.compose.yaml` | Opens the restored data in an isolated copy of the app |
| `tests/` | Storage and edge test (STO), account test (CON) and full stack test (STK) |

`apps/readest-app/src/__tests__/docker/easypanel-compose.test.ts` checks the
security rules in these files. Run it after every change here:

```bash
cd apps/readest-app
pnpm test --run src/__tests__/docker/easypanel-compose.test.ts
```

## Installing

Steps 1 to 5 worked on the first install. Backups were only added later, in an
update. **Step 6 hasn't been tested yet.** Stop if a result is different. Don't
change the service by trial and error, and don't add real books before backups
work and a restore has been tested.

1. Make sure the server has at least 3.5 GB of RAM and 20 GB of disk free, and
   no volume from an earlier install:

   ```bash
   docker volume ls --filter name=readest- --format '{{.Name}}'
   ```

   **If this shows `readest-db-data`, `readest-db-config`, `readest-files`,
   `readest-files-meta`, `readest-control` or `readest-backup-config`, stop.**
   They belong to another install.
2. In EasyPanel, create a Compose service **without a domain**. Use this
   repository as its Git source, the approved branch, and
   `docker/easypanel/compose.yaml` as the compose file.
3. Follow [Secrets](#secrets).
4. Deploy. In the deploy log, check that the six volumes above were created. In
   the service logs, check that `storage-setup` and `backup-setup` show `done`, and
   that `db` applied the last file in `docker/volumes/db/migrations` and shows
   `PostgreSQL init process complete`. Every container must be running, except
   those two, which end with code 0.
5. Add the domain from `PUBLIC_URL` to **`edge`, port 80**, with HTTPS. Never add
   one to another service. **Deploy again**, or the address returns `502`: that
   deploy connects `edge` to EasyPanel's proxy. From another network, check that:
   - `/` opens over HTTPS, and HTTP redirects to it;
   - `/auth/v1/admin/users` and `/readest-files/` return `403`.
6. Follow [Accounts](#accounts). Then sign in from another browser, and check
   that a new account can't be created.

## Updating

Back up first. **Until backups are ready, don't update a server that has real
books.**

1. Compare the files in `docker/volumes/db/migrations` between both versions. If
   there are new ones, stop: the safe way to apply them isn't ready yet. A deploy
   only applies migrations to a new database.
2. Change the image digest in `compose.yaml`, then commit and push it. Note the
   old one, so you can go back if there were no migrations. Note a book's
   SHA-256 too, such as with `sha256sum` on a downloaded file.
3. Deploy. In the log, check that `client` was recreated and **no volume was
   created**.
4. Sign in and check the library, the reading position, the notes and that
   book's SHA-256.

A deploy may not recreate a container when only a mounted file changed, such as
`edge/default.conf`. Use **Restart** in EasyPanel, then check the result.

To recreate every container without changing the version, stop the service and
deploy again. Then repeat step 4 and check that no volume was created.

**Never run `docker compose down -v`, delete the service to fix a problem or
remove a volume.** The volumes hold all the accounts and books.

## Secrets

1. On a trusted computer with Node.js, run:

   ```bash
   node docker/easypanel/generate-secrets.mjs
   ```

   This creates `docker/easypanel/.env`, which Git ignores. The script never
   shows the secrets. With an existing `.env`, it only adds missing backup
   secrets. **On Windows, the
   file gets the folder's permissions, so use a folder only you can open.**
2. In that file, fill in `PUBLIC_URL` with the public address, with `https://`
   and no slash at the end.
3. Copy the contents into the service's environment settings in EasyPanel, and
   turn on the option to create a `.env` file. Without it, the settings are
   ignored. The start fails if any setting is empty.
4. Keep a copy in a password manager, then delete the file from the computer.

Don't send the secrets in chats, put them in commands or add them to Git.
`SERVICE_ROLE_KEY` gives full access to the data and must never be in the app.

**Don't generate new secrets for a server that already has data.** The database
keeps its own copy of `POSTGRES_PASSWORD` and `JWT_SECRET`, so changing them
only in EasyPanel makes the services fail. The steps to change them aren't
written yet.

### Storage keys

There are two storage keys:

- **Administrator** (`STORAGE_ROOT_*`): only `storage` and `storage-setup` get
  it.
- **App** (`STORAGE_APP_*`): it can read, write and delete files in
  `readest-files`. It can't list them, use other buckets or change its own
  access.

On every start, `storage` writes the app's account to a file only its own user
can read. Then `storage-setup` creates the bucket, sets the limits and stops. It
sends the administrator key to `curl` through standard input, so the key isn't
in the command. The web app only starts if this works.

## Backups

Once a day, at 06:00 UTC, the `backup` service:

1. pauses the app. Edge returns `503` to new requests;
2. waits for the requests in progress to end, such as uploads;
3. copies the database, its settings, the books and the storage metadata, then
   ends the pause;
4. checks the database copy, and that every uploaded book has its file;
5. encrypts the copy, sends it to Google Drive, and then reads back and checks
   **all** the data there. Only then is the backup valid;
6. keeps the latest valid backup, plus 7 daily, 4 weekly and 3 monthly ones, and
   removes the others.

If it fails, the pause ends and the alert service gets a message. The pause also
has a time limit. Every hour, the service checks that books use less than 20 GB
and that the server has at least 20 GB free. **It only warns: it doesn't block
new books.** The copy needs enough disk space for all the data, and must leave
20 GB free. Reading everything back uses as much download traffic as all the
backups together.

**If the `backup` container is stopped in the middle of a pause, the app stays
unavailable until that container starts again.** It removes the pause when it
starts.

### Setting up backups

1. Follow [Secrets](#secrets) to add `BACKUP_DB_PASSWORD` and `RESTIC_PASSWORD`,
   then deploy. **Keep `RESTIC_PASSWORD` away from the server. Without it, no one
   can open the backups.**
2. At a service that warns when a job doesn't run, such as Healthchecks.io,
   create a check with a period of one day and a grace time of a few hours. Its
   address must accept `/fail` at the end. Turn on its notifications and treat
   the address like a password.
3. rclone's shared Google client stops working during 2026, so [create your
   own](https://rclone.org/drive/#making-your-own-client-id), with two changes:
   - under **Data Access**, add only
     `https://www.googleapis.com/auth/drive.file`, not the scopes listed there;
   - under **Audience**, **publish the app**. In "Testing", Google ends the
     access after a week, and the backups stop. Google may first require two
     addresses under **Branding**. Check that the text in `edge/pages/` is right
     for your server, then use `/backup-info` as the home page and
     `/backup-info/privacy` as the privacy policy, both after your
     `PUBLIC_URL`. Add its domain to the authorized ones.

   **Keep the client ID and secret away from the server, with
   `RESTIC_PASSWORD`.** Only this client can use the backups in Google Drive, so
   a restore may need them. Don't delete its Google Cloud project.
4. Install rclone on a computer with Node.js and a browser. In the repository
   folder, run the command below and authorize the access in the browser. **Don't
   use `rclone config` instead: it shows the access on the screen.**

   ```bash
   node docker/easypanel/authorize-drive.mjs
   ```

   It creates `readest-gdrive.conf` in your user folder. Copy its contents
   without showing them to anyone.
5. In EasyPanel, open a terminal in the `backup` container and run this. Paste
   the contents and then the address. Neither is shown on the screen. When it
   says `Saved. Google Drive works.`, delete `readest-gdrive.conf` and clear the
   clipboard:

   ```bash
   bash /backup.sh setup
   ```

6. In that terminal, make the first backup. It must end with
   `DONE: the backup is valid`. Then list the backups:

   ```bash
   bash /backup.sh now
   bash /backup.sh list
   ```

7. Check that the alert service got the result, and test a restore.

Until step 5 is done, the `backup` logs say `NOT SET UP` every hour. The access
to Google Drive and the alert address stay in the `readest-backup-config` volume,
and nothing backs them up.

### Restoring

**This hasn't been tested yet.** A restore only writes to new volumes. It first
reads and checks all the data in the backup, and stops if any volume isn't
empty. The running service isn't changed.

Both services below are temporary. **Never add a domain to them.**

1. Create a Compose service with this repository and
   `docker/easypanel/restore.compose.yaml`. Set only `RESTORE_NAME`, to a new
   name, and `RESTIC_PASSWORD`, to the key of the backup. Create the `.env` file
   and deploy. In the deploy log, check that it only created the five
   `readest-restore-<name>-*` volumes.
2. Use `authorize-drive.mjs` to authorize Google Drive again, with the **same
   client** used for the backups. Another client can't see them.
3. In the terminal of `restore`, run `bash /backup.sh setup`. A restore doesn't
   send alerts, so use `https://example.com` as the alert address. Then run:

   ```bash
   bash /backup.sh restore
   ```

   It must end with `DONE: restored to the new volumes`. Delete
   `readest-gdrive.conf` from your computer and clear the clipboard.
4. Create another Compose service, with `docker/easypanel/restore-app.compose.yaml`.
   Copy the settings from the original server, with these changes:

   | Setting | Value |
   |---|---|
   | `RESTORE_NAME` | The name from step 1 |
   | `PUBLIC_URL` | `http://localhost:8088` |
   | `BACKUP_DB_PASSWORD`, `RESTIC_PASSWORD` | `unused` |

   Docker Compose requires the last two, but the copy doesn't use them. The
   restored database needs the original values of the others. Create the `.env`
   file and deploy. The log must show that it created only the
   `readest-restore-<name>-control` volume.
5. From your computer, open a tunnel to the copy, and keep this terminal open.
   Replace `<server>` with the server's SSH name, and `<edge-address>` with the
   internal address of the copy's `edge` container:

   ```bash
   ssh -N -L 127.0.0.1:8088:<edge-address>:80 <server>
   ```

6. Open `http://localhost:8088` in a private window. Check sign-in, the library,
   reading progress and notes. Open an EPUB and a PDF, and compare the SHA-256 of
   their files with the originals. Then upload, download and delete a new test
   file. Also check that the original service and its volumes didn't change.

When done, close the tunnel. Deleting the temporary services and their volumes
is a separate step: list the exact names and confirm them first. **Never delete
the original volumes.** The steps to use restored data on the real server aren't
written yet.

## Accounts

Sign-up and anonymous access are closed from the first start, and no setting in
`.env` can open them. Sign-in administration is blocked on the public address.
To create an account:

1. In EasyPanel, open a terminal in the `client` container. Don't use a server
   terminal, the `docker exec` command or a script.
2. Run this command and type the email:

   ```bash
   node /account.mjs create
   ```

3. Let **the account owner** type the password twice. It needs at least 12
   characters and isn't shown on the screen.

The script only works in an interactive terminal and refuses passwords sent as
an argument or through a pipe. Error messages never include what the sign-in
service answered, because the answer could repeat the password.

### Forgotten passwords

There is no email server, so the app can't send password reset links. An
administrator changes the password the same way, and the owner types it:

```bash
node /account.mjs password
```

## Storage

Readest talks to storage over the S3 protocol. The files stay on this server, in
[Versity Gateway](https://github.com/versity/versitygw) (Apache-2.0).

| | |
|---|---|
| Version | `v1.11.0` |
| Image | `versity/versitygw:v1.11.0@sha256:8319a530d08d537426e2f855bae5280709795dc73a3f0c347973ef915d6343c5` |
| Memory used in the test | Up to 13 MB, not counting the disk cache, with a 500 MB file |

MinIO was ruled out because its repository is archived. SeaweedFS was the
fallback and wasn't needed, because Versity passed every check.

### Folders that need a volume

| Folder | Planned volume | Contents |
|---|---|---|
| `/data` | `readest-files` | One folder per bucket with the stored files, plus `.vgwlocks` |
| `/meta/iam` | `readest-files-meta` | Accounts and their secret keys |
| `/meta/sidecar` | `readest-files-meta` | File and bucket metadata, including the access policy |

**Back up and restore both volumes together.** With `--sidecar`, metadata is
stored as regular files, so the copy doesn't need extended attributes (xattrs).
`/meta/iam` holds secrets, so backups must be encrypted.

The gateway also needs these settings:

- `--fsync`, to write each file to disk before confirming the upload;
- an app account with the `user` role. A bucket policy lets it read, write and
  delete files in `readest-files` only. The app never gets the root account.

### Edge rules

STO passed with the full `edge/default.conf`. Run it again after changing that
file, and keep these rules:

- Pass the path, query and `Host` to storage unchanged, or signed links fail.
- Allow only `GET`, `HEAD` and `PUT` on files, and block requests for the bucket.
- Set `access_log` inside `server`. Otherwise, the nginx image's own log also
  records the signed links.
- Keep `error_log` off, because its messages include signed links and sign-in
  tokens. The access log still has the status codes from edge and the service
  behind it.
- Keep the 40 MB limit on the other routes. The web image can hold requests of
  up to 1 GB in memory, even without sign-in.
- Keep the block on `/auth/v1/admin` above the other regex routes. nginx uses
  the first one that matches.
- Keep the real visitor address (`real_ip`). Otherwise, all visitors share the
  same request limits.
- An upload refused by storage can show up as `502` if storage closes the
  connection while the client is still sending. The file isn't stored.

### Security updates

1. Watch [Versity releases](https://github.com/versity/versitygw/releases)
   (on GitHub: **Watch > Custom > Releases and Security alerts**) and read the
   release notes for security fixes.
2. Change the version **and** digest in `compose.yaml` and
   `tests/storage.compose.yaml`. Never use `latest`.
3. Run both phases of the test below before updating the real service.
4. Back up both volumes before the update.

Follow the same steps for the nginx image. The database, sign-in, API and gateway
versions must match `docker/compose.yaml`.

## Storage and edge test (STO)

The test uses fake data in a temporary compose service. It has no domain, public
ports, Docker socket or server folders. It is limited to 992 MB of RAM and one
CPU, and it checks before each step that the server has at least 2 GB of RAM and
20 GB of disk free.

The AWS SDK versions in `tests/storage.compose.yaml` must match the ones Readest
uses. To run the test:

1. Make sure the server has at least 3.5 GB of RAM free.
2. Build the compose file with everything inlined, and note the two hashes:

   ```bash
   node docker/easypanel/tests/render.mjs storage.compose.yaml > sto.yaml
   sha256sum docker/easypanel/tests/storage.mjs docker/easypanel/edge/default.conf
   ```

3. Create a temporary compose service with a unique name and any small compose
   file. EasyPanel may report `ENOENT` and still create it, so check before
   trying again. Then replace its content with `sto.yaml`.
4. Set these variables and **turn on the option to create a `.env` file**
   (`createDotEnv` in the API). Without it, EasyPanel ignores the values. Use a
   `STO_SET` that has never been used, so the volumes start empty, and a new
   `STO_RUN`:

   ```env
   STO_SET=a
   STO_RUN=1
   ```

5. Deploy. If the API times out, check the deploy before starting another one.
   In the deploy log, check that `storage`, `restored`, `app`, `edge`
   and `tester` were **created or recreated**, and that five `readest-sto-<set>-*`
   volumes were created. **If a container is only listed as `Running`, the
   results are from an earlier run.** Changing only the inlined files may not
   recreate the containers, so change `STO_RUN` every time.
6. Open the `tester` logs on the service page. The EasyPanel API can't read
   compose logs unless Loki is on. Check that both hashes match step 2 and wait
   for `RESULT phase=1 passed=21 failed=0`.
7. To test persistence, keep `STO_SET`, change only `STO_RUN` and deploy again.
   Check that the five containers were recreated and no volume was created. Then
   check the hashes again and wait for `RESULT phase=2 passed=6 failed=0`.
8. Stop **only** the temporary service. If the API times out, check whether it
   stopped before trying again.

Phase 2 removes the test files from the main storage. The restored copies, test
keys and logs stay in the volumes until those are deleted.

## Account test (CON)

This test runs the real database, sign-in service and gateway, plus a log
collector and a tester. The tester runs `account.mjs` in a simulated terminal to
create an account and change its password. It checks that only the new password
works, and looks for the passwords in the terminal output, the shell history and
the service logs.

It has no domain, public ports or named volumes. The database stays in memory.
The limits add up to 1168 MB of RAM and one CPU. The test doesn't use edge, the
web image or the EasyPanel terminal.

Stop STO first, and preferably use a separate service. If you reuse the STO
service, its old containers stay on the server. Follow the STO steps, except
for phase 2, with these changes:

1. Use `account.compose.yaml`, and note the hashes of these two files:

   ```bash
   node docker/easypanel/tests/render.mjs account.compose.yaml > con.yaml
   sha256sum docker/easypanel/account.mjs docker/easypanel/tests/account-test.mjs
   ```

2. Set these variables instead of the STO ones: `CON_RUN`, `PUBLIC_URL`,
   `POSTGRES_PASSWORD`, `JWT_SECRET`, `ANON_KEY` and `SERVICE_ROLE_KEY`. Use a
   made-up address, such as `https://readest.example`. **Create secrets only for
   this test, and never use the real ones.**
3. In the deploy log, check that `collector`, `db`, `auth`, `kong` and `tester`
   were created or recreated.
4. Check both hashes in the `tester` logs and wait for
   `RESULT passed=13 failed=0`. Change `CON_RUN` each time you run the test.

## Full stack test (STK)

This test runs the services from `compose.yaml`, with the changes in
`tests/stack.compose.yaml`, and the official web image. It checks sign-in,
separation between accounts, file links, secrets, memory use, and whether the
data survives a new app version and new containers. It also checks that a new
database gets every migration. The other migration checks haven't been written
yet.

It has no domain, public ports, Docker socket or server folders. The stack uses
the memory limits in `compose.yaml`, which add up to 1792 MB. The tester is
limited to 224 MB. Together, they can use up to two CPUs. The `probe` and
`prepare` containers end before the others start. Start with at least 3.5 GB of
RAM free. **If the tester logs show `ABORT`, stop the service.** If that's because
the server is low on memory or disk, do it right away: the tester can't stop the
other containers.

Rendering needs the Docker Compose command, but Docker doesn't have to be
running. Create the service and read the logs as in the STO steps, with these
changes:

1. Build the compose file, and note the hash:

   ```bash
   node docker/easypanel/tests/render.mjs stack.compose.yaml > stk.yaml
   sha256sum docker/easypanel/tests/stack.mjs
   ```

2. Set all the settings in `.env.example`, `READEST_IMAGE_DIGEST` and the
   variables below. **Create
   secrets only for this test, and never use the real ones.** Use a made-up
   address, such as `https://readest.example`. The current image is the one in
   `compose.yaml`. The earlier one is from commit `659f8716a`:
   `sha256:e87525bed70c883746c2902319997cfd262af6cd6991fb46d471013af1f7093d`.

   | Run | Phase | Image | `STK_SET` | `STK_DATA` | `STK_RUN` | `STK_SIGNUP_CLOSED` |
   |---|---|---|---|---|---|---|
   | Planned failures | 1 | Earlier | `a` | `a` | `1` | `false` |
   | Planned failures | 3 | Earlier | `a` | `b` | `2` | `true` |
   | Real test | 1 | Earlier | `c` | `c` | `3` | `true` |
   | Real test | 2 | Current | `c` | `c` | `3` | `true` |
   | Real test | 3 | Current | `c` | `c` | `4` | `true` |

   The phase goes in `STK_PHASE`. Both runs need volumes that have never been
   used. If one starts over, use a new `STK_SET`, `STK_DATA` and `STK_RUN`.

3. After each deploy, check the hash in the `tester` logs and wait for `RESULT`.
   The planned failures must show up only in the checks they affect: open sign-up
   in phase 1, and the missing account, data and files in phase 3. Every check in
   the real test must pass.
4. Stop **only** this service. The test creates up to 14 volumes, all starting
   with `readest-stk-`. If a run starts over, it can create more.

## Cleaning up after a test

List what would be deleted and get approval first. Delete only the temporary
service, the containers it left behind, and the `readest-sto-*` or
`readest-stk-*` volumes created by this test.

Deleting the service doesn't remove the volumes: in our test, all of them were
still there. We found no EasyPanel API to list or delete volumes by name, so use
a terminal on the server:

1. Delete the service in EasyPanel.
2. List the containers and volumes that are left, and compare them with the
   approved list:

   ```bash
   docker ps -a --filter name=<project>_<service>-
   docker volume ls --filter name=readest-sto- --filter name=readest-stk-
   ```

3. Delete each approved container by its full name with `docker rm`. Even stopped
   containers prevent Docker from deleting their volumes.
4. Delete each approved volume by its full name with `docker volume rm`. Docker
   refuses to delete a volume that a container still uses. Don't force it.
5. List both again to check that they are gone.

**Never delete the EasyPanel project to clean up.** That would also delete every
other service and volume in it. Don't run a general Docker prune either, because
it can affect other projects.
