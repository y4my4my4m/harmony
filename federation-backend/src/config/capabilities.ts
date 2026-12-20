/**
 * What this server supports beyond 1.8.12, listed by /instance-info for the native apps: one
 * app binary talks to any instance, and an instance updates only when its admin updates it. Each
 * capability names a feature whose RPCs, columns or routes the app needs; the app hides a feature
 * whose capability is absent. Servers before 1.9.0 list none.
 */
export const CAPABILITIES = [
  // Key relay and per-channel history visibility: fulfill_megolm_key_request,
  // get_relayable_key_requests, set_channel_history_visibility, channel_encryption_settings
  // .history_visibility (20261028100001, 20261028200001).
  'encrypted-history',
  // Outgoing webhooks and the instance's webhook settings: create_outgoing_webhook and the
  // admin_* webhook RPCs (20261028600001).
  'outgoing-webhooks',
  // create_channel's description, slowmode and encryption arguments (20261030700001).
  'channel-create-options',
  // profiles.instance_role, the staff role of a remote account on its own instance
  // (20261030100001).
  'instance-staff-roles',
  // The stickers table and bucket, create_sticker, update_sticker, delete_sticker and
  // create_report's p_reported_sticker_id (20261031200001).
  'custom-stickers',
  // Server directories: servers.federation_discoverable written through update_server,
  // GET /servers/directory, GET /directory/remote and /directory/peers (20261105100001).
  'server-directory',
  // The admin panel's invitations: /admin/invites and the admin_* invitation functions
  // (20261105980001).
  'instance-invites',
  // Chat message polls over federation: message_polls.remote, get_message_polls' remote column,
  // create_message_poll's POLL_HOST_UNSUPPORTED and servers.federation_metadata.message_polls
  // (20261105990001).
  'federated-polls',
  // get_funding_summary and the supporter message RPCs (20261106100001).
  'supporter-messages',
  // Sign-up limits: the signup_* keys of instance_config and signup_refusal_counts, read by
  // before_user_created_hook (20261109100001). On an older instance a save would have no effect.
  'signup-limits',
  // Sign-up captcha: the signup_captcha_* keys of instance_config and signup_captcha_counts, read by
  // before_user_created_hook, and its 428 answer (20261111100001).
  'signup-captcha',
  // Registration per sign-in method: instance_config.registration_policy and signup_providers,
  // read by before_user_created_hook, and signup_invite_pass (20261126500001).
  'signup-methods',
  // leave_thread and thread_departures (20261110300001).
  'thread-departures',
  // Invite widgets for websites: GET /widget/invite/:code and its badge.svg.
  'invite-widgets',
  // Instance limits: antispam account_* and bot keys, admin_set_limit_exempt, limit_exempt_accounts,
  // profiles.dm_policy, max_servers_per_user, max_bots_per_user, drive_instance_limit_mb (20261109200001).
  'instance-limits',
  // The admin panel's signup review and bulk suspension: staff_recent_signups, staff_signup_groups,
  // staff_signup_daily, staff_bulk_suspend_preview, staff_bulk_set_suspended (20261109500001).
  'signup-review',
  // Deleting accounts from the signup review, which frees their usernames:
  // admin_delete_accounts_preview, admin_delete_accounts (20261109800001).
  'account-removal',
  // A copy's channels and categories as their host describes them: channels.host_flags and
  // channel_categories.host_flags (20261109900001).
  'channel-host-flags',
  // Following import and copying a moved account's profile: start_following_import,
  // get_my_following_import, cancel_my_following_import, POST /account/profile/copy (20261109700001).
  'following-import',
  // Bot slash commands: get_channel_bot_commands, invoke_bot_command, get_my_bot_interactions, the
  // bot_interaction:update user event and messages.metadata.interaction (20261110400001).
  'bot-commands',
  // Slash commands in channels of copies, through their hosts: POST /bot-commands/remote/list and
  // /remote/invoke, remote_bot_interactions in get_my_bot_interactions (20261220100001).
  'bot-commands-federation',
  // Voice occupancy announced by the database: trigger z_voice_participants_joined and
  // voice_channel_announce. The voice-channels and voice-channel topics take no client's send
  // (20261110100001).
  'voice-announce',
  // Server members by range, search and id: get_server_member_list, search_server_members,
  // get_server_member_roles, get_server_role_member_counts and server_member_stats (20261113100001).
  'member-directory',
  // Call signals through send_signal, which names the sender: harmony-voice-<room>,
  // dm-call:<conversation> and easter-egg:<room> take no client broadcast (20261124100001);
  // voice_ice_servers names the instance's STUN and TURN servers (20261124100002). An app on an older
  // instance broadcasts its signals itself.
  'signal-relay',
  // Activity sessions with players of other instances: remote_activity_sessions in
  // get_activity_sessions and get_activity_session, POST /activities/remote/ticket and
  // /activities/remote/start (20261130100001). /instance-info's federatedActivities is the switch.
  'federated-activities',
  // Direct-message call membership recorded by the database: dm_call_participants, join_dm_call,
  // heartbeat_dm_call, leave_dm_call and the call-membership broadcast on dm-call:<conversation>
  // (20261201100001). An app on an older instance reads membership from presence.
  'dm-call-membership',
  // Bots as message authors, many per request: get_bot_authors (20261204100001). An app on an older
  // instance reads each bot through get_bot_profile.
  'bot-authors',
  // presence_heartbeat takes p_platform and p_idle; profiles.presence_show_mobile (20261205200001).
  // An app on an older instance sends the three-argument call, with away as status 2.
  'presence-platforms',
  // Forum channels: channels.type 15, forum_settings, forum_tags, create_forum_post,
  // list_forum_posts and permission bit 32, MANAGE_THREADS (20261203100001). On an older instance
  // create_channel takes type 15 unchecked and MANAGE_CHANNELS moderates threads.
  'forum-channels',
] as const;

export type Capability = (typeof CAPABILITIES)[number];
