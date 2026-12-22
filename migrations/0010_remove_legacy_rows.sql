-- Rows left by the retired port monitor and the removed health monitor are never read.
DELETE FROM status_events WHERE server_id IN (SELECT id FROM servers WHERE ports <> 'tailscale');
DELETE FROM notification_outbox WHERE server_id IN (SELECT id FROM servers WHERE ports <> 'tailscale');
DELETE FROM servers WHERE ports <> 'tailscale';
DELETE FROM runtime_state WHERE key IN ('monitor-health', 'monitor-health-lock');
