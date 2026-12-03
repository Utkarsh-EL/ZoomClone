-- Read-only views for the admin dashboard's SQL panel. Credentials stay excluded:
-- zoom.participant_credentials has no inspection view.
CREATE VIEW zoom.inspect_media_intentions AS SELECT * FROM zoom.media_intentions;
CREATE VIEW zoom.inspect_groups AS SELECT * FROM zoom.groups;
CREATE VIEW zoom.inspect_group_members AS SELECT * FROM zoom.group_members;
CREATE VIEW zoom.inspect_group_events AS SELECT * FROM zoom.group_events;
GRANT SELECT ON zoom.inspect_media_intentions, zoom.inspect_groups, zoom.inspect_group_members, zoom.inspect_group_events TO zoom_inspector;
