-- The app role may only update whitelisted columns of channels (see 0007).
GRANT UPDATE (reply_delay_seconds) ON channels TO microagent_app;
