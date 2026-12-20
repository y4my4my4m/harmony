#!/usr/bin/env bash
# =============================================================================
# Harmony self-host updater
# =============================================================================
# Steps; a failure stops the update and says what state it left:
#   1. check out the new code. Edits to tracked files are saved in
#      backups/local-edits-*; one of supabase-overrides.yml or docker-compose.yml
#      moves into docker-compose.override.yml when Compose renders the same
#      configuration from it there, the supabase/.env variables it reads moving
#      to .env, and the rest cross the checkout by three-way merge. An edit in
#      conflict, or a signal, leaves the checkout where it was with the edits;
#      the override's settings the release changes are named
#      (local_edits_keep, carry_edits, override_changes_warn, lib.sh)
#   2. merge new configuration keys (configure.sh --non-interactive); the image
#      tag follows the checkout (X.Y.Z at tag vX.Y.Z, otherwise edge); the auth,
#      storage and realtime images (GOTRUE_IMAGE, STORAGE_IMAGE, REALTIME_IMAGE)
#      are the Supabase stack's own unless older than supabase-overrides.yml
#      needs. An install whose .env has no ENABLE_ANALYTICS
#      gets log collection off: analytics and vector are removed and the logs
#      they stored deleted (analytics_default_off, lib.sh). One with no
#      ENABLE_STUDIO gets Studio off: studio and meta are removed
#      (studio_default_off, lib.sh). One still named Harmony as releases up to
#      1.9.7 offered, without INSTANCE_NAME_CHOSEN, is named after its domain
#      (instance_name_unchosen, lib.sh)
#   3. empty container logs over 100 MB, which only a container created without
#      log rotation reaches (trim_container_logs, lib.sh); delete old update
#      backups when that brings backups/ to 1 GB free (reclaim_update_backups,
#      lib.sh); stop when less than 1 GB stays free beside self-host/ or Docker's
#      data directory. A path absent from this machine (DockerRootDir of a remote
#      daemon or of Docker Desktop's VM) is not checked
#   4. pull the images (or build Harmony's with HARMONY_BUILD=1); the running
#      stack is untouched
#   5. back up the database and the config files into backups/, after deleting
#      old update backups when that brings free space to the last dump's size
#      plus 1 GB, which backup.sh requires
#   6. apply new migrations while the old containers keep running; a name from
#      step 2 replaces Harmony in instance_config (instance_name_default_renamed);
#      invite and closed registration move from the auth service's sign-up switch
#      to the sign-up hook once the hook applies them (registration_hand_over, lib.sh)
#   7. recreate the containers whose image or configuration changed; a Redis
#      that cannot load its append-only file gets it repaired (redis_recover, lib.sh)
#   8. delete update backups past the newest 5 of each kind, when this run wrote
#      one (prune_update_backups, lib.sh)
#
# Usage:
#   bash update.sh                        see "Target" below
#   HARMONY_REF=v1.6.8 bash update.sh     a tag, branch or commit
#   (harmony update --version 1.6.8 sets HARMONY_REF)
#
# Target without HARMONY_REF: a checkout on a release tag moves to the newest
# release; a checkout on a branch fast-forwards it (master: the edge channel).
#
#   HARMONY_REMOTE        git remote to fetch (default origin)
#   HARMONY_SKIP_BACKUP=1 no backup (one was taken some other way)
#   HARMONY_KEEP_UPDATE_BACKUPS=N update backups kept of each kind (also read
#                         from .env; default 5, 0 keeps all)
#
# Nothing here deletes volumes, data directories or any other backup, and the
# newest update backup stays.
# =============================================================================
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

SCRIPT_DIR="$SELF_HOST_DIR"
REMOTE="${HARMONY_REMOTE:-origin}"

STEP=start
BACKUP_PATH=""
# shellcheck disable=SC2317
on_exit() {
	local rc=$?
	# An interrupted step 1 returns the edits it set aside.
	[[ -z "$MOVE_FILE" ]] || local_edits_undo_move
	[[ -z "$MOVE_TMP" ]] || rm -rf "$MOVE_TMP"
	carry_restore
	[[ $rc -eq 0 ]] && return
	printf '\nUpdate stopped during: %s\n' "$STEP" >&2
	case "$STEP" in
		code)      echo "The checkout is unchanged or at the target; no container was touched." >&2
		           [[ -z "$EDITS_DIR" ]] || echo "Edits to tracked files are saved in self-host/${EDITS_DIR#"$SELF_HOST_DIR/"}." >&2 ;;
		configure) echo "New code is checked out; containers still run the previous version. Fix the error and re-run the update." >&2 ;;
		space)     echo "New code is checked out; containers still run the previous version, the database is unchanged. Free space and re-run the update." >&2 ;;
		images)    echo "Containers still run the previous version; the database is unchanged. Re-run the update once images are available." >&2 ;;
		backup)    echo "No migration was applied; containers still run the previous version." >&2 ;;
		migrate)   echo "The database is at the last migration that succeeded; the failed one may be partly applied, and running the update again completes it. Containers still run the previous version." >&2
		           [[ -z "$BACKUP_PATH" ]] || echo "Pre-update backup: $BACKUP_PATH (harmony restore it to return to the old database)." >&2 ;;
		restart)   echo "Migrations are applied; some containers may still run old images. Check 'docker compose ps' and re-run 'docker compose up -d'." >&2 ;;
	esac
}

main() {
	cd "$SCRIPT_DIR"
	trap on_exit EXIT
	# Without these, the EXIT trap of a signalled bash sees status 0.
	trap 'exit 129' HUP
	trap 'exit 130' INT
	trap 'exit 143' TERM

	[[ -f "$ENV_FILE" ]] || die "self-host/.env is missing; this is not a configured install (run harmony install)"
	command -v git >/dev/null || die "git is required"

	# --- 1. code -----------------------------------------------------------------
	local prev now
	prev="$(git -C "$REPO_DIR" rev-parse HEAD)"
	if [[ "${1:-}" == --code-updated ]]; then
		prev="${2:-$prev}"
	else
		STEP=code
		update_code
		now="$(git -C "$REPO_DIR" rev-parse HEAD)"
		if [[ "$now" != "$prev" ]]; then
			# Continue in the new update.sh: its steps are the ones the new
			# code expects.
			trap - EXIT
			exec bash "$SCRIPT_DIR/update.sh" --code-updated "$prev"
		fi
	fi
	now="$(git -C "$REPO_DIR" rev-parse HEAD)"
	if [[ "$now" == "$prev" ]]; then
		info "Code at $(git -C "$REPO_DIR" describe --tags --always) (unchanged)"
	else
		info "Code $(git -C "$REPO_DIR" rev-parse --short "$prev") -> $(git -C "$REPO_DIR" describe --tags --always)"
	fi

	# --- 2. configuration --------------------------------------------------------
	STEP=configure
	local unchosen=false studio_unset=false name_unchosen=false
	analytics_unchosen && unchosen=true
	studio_unchosen && studio_unset=true
	instance_name_unchosen && name_unchosen=true
	bash "$SCRIPT_DIR/configure.sh" --non-interactive </dev/null
	if $unchosen && ! truthy "$(env_get "$ENV_FILE" ENABLE_ANALYTICS)"; then analytics_default_off; fi
	if $studio_unset && ! truthy "$(env_get "$ENV_FILE" ENABLE_STUDIO)"; then studio_default_off; fi

	# --- 3. disk space ------------------------------------------------------------
	STEP=space
	trim_container_logs || true
	reclaim_update_backups "$DISK_RESERVE_KB"
	local dir free
	for dir in "$SCRIPT_DIR" "$(docker_root)"; do
		[[ -n "$dir" ]] || continue
		free="$(free_kb "$dir")"
		[[ "$free" =~ ^[0-9]+$ ]] || continue
		if (( free < DISK_RESERVE_KB )); then
			die "$(human_kb "$free") free on $(mount_of "$dir") ($dir); an update pulls images and writes a backup, and leaves at least $(human_kb "$DISK_RESERVE_KB") free. Old backups in $BACKUP_DIR can go once copied off this machine; docker image prune removes unused images."
		fi
	done

	# --- 4. images ---------------------------------------------------------------
	STEP=images
	pull_images

	# --- 5. backup ---------------------------------------------------------------
	STEP=backup
	if [[ "${HARMONY_SKIP_BACKUP:-}" == 1 ]]; then
		warn "HARMONY_SKIP_BACKUP=1: no backup taken"
	else
		reclaim_update_backups $(( $(last_dump_kb) + DISK_RESERVE_KB ))
		bash "$SCRIPT_DIR/backup.sh" create --no-storage \
			--label "$(git -C "$REPO_DIR" rev-parse --short "$prev")-to-$(git -C "$REPO_DIR" rev-parse --short "$now")"
		BACKUP_PATH="$(latest_backup)"
	fi

	# --- 6. migrations -----------------------------------------------------------
	STEP=migrate
	bash "$SCRIPT_DIR/bootstrap.sh" --migrations-only
	if $name_unchosen; then instance_name_default_renamed; fi
	registration_hand_over

	# --- 7. restart --------------------------------------------------------------
	STEP=restart
	info "Recreating changed containers..."
	compose up -d
	redis_recover || true
	# The Caddyfile is bind-mounted as a file, which pins its inode; git
	# replaces the file, so a running Caddy keeps the old one until restarted.
	if ! git -C "$REPO_DIR" diff --quiet "$prev" "$now" -- self-host/Caddyfile; then
		info "Caddyfile changed; restarting Caddy..."
		compose restart caddy
	fi
	if ! git -C "$REPO_DIR" diff --quiet "$prev" "$now" -- self-host/media-cache.conf; then
		info "media-cache.conf changed; restarting the media cache..."
		compose restart media-cache
	fi
	compose ps --format 'table {{.Name}}\t{{.Image}}\t{{.Status}}'

	# --- 8. old backups -------------------------------------------------------------
	STEP=done
	[[ -z "$BACKUP_PATH" ]] || prune_update_backups
	echo
	ok "Update complete ($(env_get "$ENV_FILE" HARMONY_VERSION))."
	info "Check the instance: harmony doctor"
}

# Saves the edits to tracked files and moves those of the Compose files into
# docker-compose.override.yml (local_edits_save, local_edits_to_override; lib.sh).
# A process substitution would run the move in a subshell, out of on_exit's reach.
local_edits_keep() {
	local what f
	EDITS_DIR="$(local_edits_save)"
	[[ -n "$EDITS_DIR" ]] || return 0
	info "Edits to tracked files ($(tracked_edits | paste -sd ' ')) saved in self-host/${EDITS_DIR#"$SELF_HOST_DIR/"}"
	local_edits_to_override > "$EDITS_DIR/moved"
	while read -r what f; do
		case "$what" in
			moved)     ok "$f: the edit now lives in self-host/docker-compose.override.yml" ;;
			env)       ok "$f: moved from supabase/.env to .env, where docker-compose.override.yml reads it" ;;
			unchanged) ok "$f: the edit changed no setting; the file is back at the release" ;;
		esac
	done < "$EDITS_DIR/moved"
}

# die_switch TARGET: the reason carry_edits gave for not reaching TARGET.
die_switch() {
	[[ -n "$CONFLICTS" ]] || die "git could not check out $1 ('git -C $REPO_DIR status')"
	die "edits to $CONFLICTS conflict with $1. The checkout is back at $(git -C "$REPO_DIR" describe --tags --always) with the edits in place, and they are saved in self-host/${EDITS_DIR#"$SELF_HOST_DIR/"}. Compose settings belong in self-host/docker-compose.override.yml (https://docs.mony.lol/self-host/configuration#local-changes): move the edit there, return the file to the release with 'git -C $REPO_DIR checkout -- FILE', and re-run the update."
}

update_code() {
	local branch ref="${HARMONY_REF:-}" git=(git -C "$REPO_DIR") current newest
	"${git[@]}" rev-parse --git-dir >/dev/null 2>&1 || die "$REPO_DIR is not a git checkout; update.sh updates through git"
	START_HEAD="$("${git[@]}" rev-parse HEAD)"
	START_BRANCH="$("${git[@]}" symbolic-ref -q --short HEAD || true)"
	info "Fetching $REMOTE..."
	"${git[@]}" fetch -q "$REMOTE" || die "git fetch $REMOTE failed"
	local_edits_keep
	if [[ -z "$ref" ]] && ! "${git[@]}" symbolic-ref -q HEAD >/dev/null; then
		# Detached: on a release tag, follow releases.
		current="$("${git[@]}" describe --tags --exact-match --match 'v[0-9]*' HEAD 2>/dev/null)" ||
			die "the checkout is detached at $("${git[@]}" describe --tags --always); set the target: harmony update --version X.Y.Z"
		"${git[@]}" fetch -q "$REMOTE" 'refs/tags/v*:refs/tags/v*' 2>/dev/null || true
		newest="$("${git[@]}" tag -l 'v[0-9]*' --sort=-v:refname | grep -v -- - | head -1 || true)"
		if [[ -z "$newest" || "$newest" == "$current" ]]; then
			info "Already on the newest release ($current)"
			return 0
		fi
		ref="$newest"
		info "Release $current -> $newest"
	fi
	if [[ -n "$ref" ]]; then
		"${git[@]}" fetch -q "$REMOTE" "refs/tags/$ref:refs/tags/$ref" 2>/dev/null || true
		if "${git[@]}" rev-parse -q --verify "refs/remotes/$REMOTE/$ref" >/dev/null; then
			carry_edits checkout -q "$ref" || die_switch "branch $ref"
			if ! carry_edits merge -q --ff-only "$REMOTE/$ref"; then
				[[ -n "$CONFLICTS" ]] || die "branch $ref has diverged from $REMOTE/$ref; reconcile it by hand"
				die_switch "$REMOTE/$ref"
			fi
		elif "${git[@]}" rev-parse -q --verify "$ref^{commit}" >/dev/null; then
			carry_edits checkout -q --detach "$ref" || die_switch "$ref"
		else
			die "$ref is no branch, tag or commit of $REMOTE"
		fi
	else
		branch="$("${git[@]}" symbolic-ref -q --short HEAD)"
		"${git[@]}" rev-parse -q --verify "$branch@{upstream}" >/dev/null ||
			die "branch $branch tracks no remote branch; set the target: harmony update --version X.Y.Z"
		if ! carry_edits merge -q --ff-only "$branch@{upstream}"; then
			[[ -n "$CONFLICTS" ]] || die "git could not fast-forward $branch (local commits; 'git -C $REPO_DIR status')"
			die_switch "$branch@{upstream}"
		fi
	fi
	override_changes_warn
}

main "$@"; exit
