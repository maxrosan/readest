// Downloads the database scripts for the full stack test (STK) from the official
// repository, where they are the same as in this fork. CFG compares the list and
// the hash with the local files.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const COMMIT = '5d820e42691949d99f93ace4a3c2cf988e93ecec';
const SHA256 = 'b8f06d625b6d4ff3359ad6beb96a45493e6b96442647b4067e822484cce440b2';
const MIGRATIONS = [
  '001_add_rsvp_position',
  '002_add_book_shares',
  '003_add_replicas',
  '004_crdt_merge_replica_fn',
  '005_replica_manifest_cursor_updated_at',
  '006_replica_more_kinds',
  '007_files_replica_grouping',
  '008_replica_keys_rpcs',
  '009_replica_opds_catalog',
  '010_replica_keys_forget',
  '011_replica_settings',
  '012_send_to_readest',
  '013_add_book_notes_global',
  '014_add_reading_stats',
  '015_add_reading_status_updated_at',
  '016_add_books_synced_at',
  '017_add_book_cover_version',
  '018_add_metadata_updated_at',
  '019_stat_pages_upsert_rpc',
  '020_stat_archives',
  '021_stat_archive_row_cap',
  '022_add_group_updated_at',
  '023_replica_bookshelf',
  '024_crosspoint_devices',
  '025_crosspoint_documents',
  '025_replica_custom_translators',
  '026_add_book_notes_ink',
  '027_replica_custom_tts',
  '028_add_book_page_count',
  '029_files_server_writes_only',
  '030_add_book_config_tts_packs',
  '031_add_book_original_filename',
  '032_add_vocabulary',
  '033_add_book_notes_crosspoint',
  '034_gift_cards',
  '035_user_sessions',
  '036_stat_pages_keep_ext',
];
const FILES = [
  'apply-migrations.sh',
  'init/schema.sql',
  'jwt.sql',
  'roles.sql',
  ...MIGRATIONS.map((name) => 'migrations/' + name + '.sql'),
];

const main = async () => {
  if (fs.existsSync('/ctl/db')) return;
  const base = 'https://raw.githubusercontent.com/readest/readest/' + COMMIT;
  const contents = [];
  for (const file of FILES) {
    const response = await fetch(base + '/docker/volumes/db/' + file);
    if (!response.ok) throw new Error(file + ' returned ' + response.status);
    contents.push(Buffer.from(await response.arrayBuffer()));
  }
  const hash = crypto.createHash('sha256').update(Buffer.concat(contents)).digest('hex');
  if (hash !== SHA256) throw new Error('the scripts are different: ' + hash);

  // Renamed at the end, so /ctl/db is always complete.
  fs.rmSync('/ctl/db.new', { recursive: true, force: true });
  FILES.forEach((file, i) => {
    const target = '/ctl/db.new/' + file;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents[i]);
  });
  fs.renameSync('/ctl/db.new', '/ctl/db');
  console.log('database scripts ready');
};

main().catch((error) => {
  console.error('prepare: ' + error.message);
  process.exit(1);
});
