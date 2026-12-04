-- D1 counts every index row touched by a write against the daily row-write quota. These two
-- indexes back no query (the record store is read by primary key and traffic counters by their
-- unique key), yet they doubled the cost of the hottest writes: each app_records upsert wrote the
-- table row plus its index row, and each traffic counter update wrote the row plus this index row.
DROP INDEX IF EXISTS idx_app_records_collection_updated;
DROP INDEX IF EXISTS idx_traffic_counters_node;
