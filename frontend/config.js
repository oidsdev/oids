// Instance configuration for the Oids web client.
//
// This is the single place the frontend learns where its API lives.
// Set apiBase to your API worker's origin (no trailing slash) after
// you deploy the worker, then deploy the frontend. The placeholder
// below is example.com (RFC 2606): the client will not reach a real
// API until you replace it.
//
// '' would mean "the same origin as this page"; use that only if you
// serve the frontend from the API worker's own domain.
window.OIDS_API_BASE = 'https://api.example.com';
