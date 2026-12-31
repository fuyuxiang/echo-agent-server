-- Only a new claim with its original request can be replayed before a run starts.
-- Existing leases remain valid until expiry, without inventing a device authorization.
ALTER TABLE project_execution_claims ADD COLUMN request_hash TEXT;
