#!/usr/bin/env bash
# Applies the bucket settings of the official server (LAUNCH.md O2, OPS-02), from the Mac only: with the two admin
# keys, which never go on the server. Safe to re-run; prints what is set at the end.
#   apps/server/deploy/production/buckets.sh
#
# Two Hetzner projects, because a Hetzner key reaches every bucket of its project:
# - Project A (16685698): the photo bucket (S3_BUCKET) and the server's photo key. Versioning on, old versions expire
#   after 30 days; the photo key may upload, read and delete photos, never purge old versions or change the bucket.
# - Project B (17325497, "subby-backups"): the backup bucket (S3_BACKUP_BUCKET, Object Lock enabled at creation) and
#   the backup writer key backup.sh uses. Every backup is locked (GOVERNANCE) for 95 days; lifecycle rules expire
#   daily/ after 8 days, weekly/ after 36, monthly/ after 95, and delete old versions a day later (once their lock has
#   ended). The writer may add, list and read backups, never delete them or change the bucket.
# Admin keys (AWS_ACCESS_KEY_ID=… and AWS_SECRET_ACCESS_KEY=… lines) in ~/subby-signing, or set PHOTO_ADMIN_KEYS and
# BACKUP_ADMIN_KEYS. Bucket names and the photo key's id come from the server's .env (no secret is read there).
# Hetzner takes up to 15 minutes to apply a change.
set -euo pipefail

HOST=${SUBBY_HOST:-subby}
PROJECT_A=16685698
PROJECT_B=17325497
PHOTO_ADMIN_KEYS=${PHOTO_ADMIN_KEYS:-$HOME/subby-signing/hetzner-photo-admin.env}
BACKUP_ADMIN_KEYS=${BACKUP_ADMIN_KEYS:-$HOME/subby-signing/hetzner-backup-admin.env}
# Until it's deleted (once the locked bucket holds a monthly backup, February 2027): the server is kept out of it.
OLD_BACKUPS=${OLD_BACKUPS:-subby-backup}
for f in "$PHOTO_ADMIN_KEYS" "$BACKUP_ADMIN_KEYS"; do [[ -r $f ]] || { echo "No admin keys at $f" >&2; exit 1; }; done

# Settings from the server's .env, by name: never the secrets.
setting() { ssh "$HOST" "grep -m1 '^$1=' /opt/subby/.env | cut -d= -f2- | sed -E 's/[[:space:]]+#.*\$//; s/[[:space:]]+\$//; s/^\"(.*)\"\$/\\1/'"; }
ENDPOINT=$(setting S3_ENDPOINT)
REGION=$(setting S3_REGION)
PHOTOS=$(setting S3_BUCKET)
BACKUPS=$(setting S3_BACKUP_BUCKET)
PHOTO_KEY=$(setting S3_ACCESS_KEY_ID)
WRITER_KEY=$(setting S3_BACKUP_ACCESS_KEY_ID)
for v in ENDPOINT REGION PHOTOS BACKUPS PHOTO_KEY WRITER_KEY; do [[ -n ${!v} ]] || { echo "$v is not set on the server" >&2; exit 1; }; done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The AWS CLI in a throwaway container; the keys only reach it through --env-file.
s3() {
  local keys=$1
  shift
  docker run --rm --env-file "$keys" -e AWS_DEFAULT_REGION="$REGION" \
    -e AWS_REQUEST_CHECKSUM_CALCULATION=when_required -e AWS_RESPONSE_CHECKSUM_VALIDATION=when_required \
    -v "$work:/work" -w /work amazon/aws-cli:2.17.0 --endpoint-url "$ENDPOINT" "$@" </dev/null
}
deny() { # sid principal bucket actions-json
  echo "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"$1\",\"Effect\":\"Deny\",\"Principal\":{\"AWS\":\"arn:aws:iam:::user/$2\"},\"Action\":$4,\"Resource\":[\"arn:aws:s3:::$3\",\"arn:aws:s3:::$3/*\"]}]}"
}
rule() { echo "{\"ID\":\"$1\",\"Status\":\"Enabled\",\"Filter\":{\"Prefix\":\"$1/\"},\"Expiration\":{\"Days\":$2},\"NoncurrentVersionExpiration\":{\"NoncurrentDays\":1}}"; }
markers='{"ID":"delete-markers","Status":"Enabled","Filter":{"Prefix":""},"Expiration":{"ExpiredObjectDeleteMarker":true}}'

echo "→ Backup bucket $BACKUPS (project B)"
s3 "$BACKUP_ADMIN_KEYS" s3api put-object-lock-configuration --bucket "$BACKUPS" \
  --object-lock-configuration '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"GOVERNANCE","Days":95}}}'
echo "{\"Rules\":[$(rule daily 8),$(rule weekly 36),$(rule monthly 95),$markers]}" >"$work/backup-lifecycle.json"
s3 "$BACKUP_ADMIN_KEYS" s3api put-bucket-lifecycle-configuration --bucket "$BACKUPS" --lifecycle-configuration file://backup-lifecycle.json
deny WriterCannotDestroy "p$PROJECT_B:$WRITER_KEY" "$BACKUPS" \
  '["s3:DeleteObject","s3:DeleteObjectVersion","s3:PutObjectRetention","s3:PutObjectLegalHold","s3:BypassGovernanceRetention","s3:PutBucketObjectLockConfiguration","s3:PutLifecycleConfiguration","s3:PutBucketVersioning","s3:PutBucketPolicy","s3:DeleteBucketPolicy","s3:DeleteBucket"]' \
  >"$work/backup-policy.json"
s3 "$BACKUP_ADMIN_KEYS" s3api put-bucket-policy --bucket "$BACKUPS" --policy file://backup-policy.json

echo "→ Photo bucket $PHOTOS (project A)"
s3 "$PHOTO_ADMIN_KEYS" s3api put-bucket-versioning --bucket "$PHOTOS" --versioning-configuration Status=Enabled
echo '{"Rules":[{"ID":"old-versions","Status":"Enabled","Filter":{"Prefix":""},"NoncurrentVersionExpiration":{"NoncurrentDays":30},"Expiration":{"ExpiredObjectDeleteMarker":true}}]}' >"$work/photo-lifecycle.json"
s3 "$PHOTO_ADMIN_KEYS" s3api put-bucket-lifecycle-configuration --bucket "$PHOTOS" --lifecycle-configuration file://photo-lifecycle.json
deny ServerCannotPurge "p$PROJECT_A:$PHOTO_KEY" "$PHOTOS" \
  '["s3:DeleteObjectVersion","s3:PutBucketVersioning","s3:PutLifecycleConfiguration","s3:PutBucketPolicy","s3:DeleteBucketPolicy","s3:DeleteBucket","s3:PutBucketObjectLockConfiguration"]' \
  >"$work/photo-policy.json"
s3 "$PHOTO_ADMIN_KEYS" s3api put-bucket-policy --bucket "$PHOTOS" --policy file://photo-policy.json

if s3 "$PHOTO_ADMIN_KEYS" s3api head-bucket --bucket "$OLD_BACKUPS" >/dev/null 2>&1; then
  echo "→ Old backup bucket $OLD_BACKUPS (project A): closed to the server"
  deny NotTheServer "p$PROJECT_A:$PHOTO_KEY" "$OLD_BACKUPS" '"s3:*"' >"$work/old-policy.json"
  s3 "$PHOTO_ADMIN_KEYS" s3api put-bucket-policy --bucket "$OLD_BACKUPS" --policy file://old-policy.json
fi

echo "→ Now set"
echo "  backup lock: $(s3 "$BACKUP_ADMIN_KEYS" s3api get-object-lock-configuration --bucket "$BACKUPS" --query 'ObjectLockConfiguration.Rule.DefaultRetention.[Mode,Days]' --output text)"
echo "  backup lifecycle: $(s3 "$BACKUP_ADMIN_KEYS" s3api get-bucket-lifecycle-configuration --bucket "$BACKUPS" --query 'Rules[].ID' --output text)"
echo "  photo versioning: $(s3 "$PHOTO_ADMIN_KEYS" s3api get-bucket-versioning --bucket "$PHOTOS" --query Status --output text)"
echo "  policies: $(s3 "$BACKUP_ADMIN_KEYS" s3api get-bucket-policy --bucket "$BACKUPS" --query Policy --output text | grep -o '"Sid":"[A-Za-z]*"'), $(s3 "$PHOTO_ADMIN_KEYS" s3api get-bucket-policy --bucket "$PHOTOS" --query Policy --output text | grep -o '"Sid":"[A-Za-z]*"')"
