# DEPRECATED: legacy Cloudflare deployment entrypoint.
# Legacy cloud-console SPA deployment (retired).
# The maintained path is CFPilot: `cfpilot edge deploy` (Worker + same-origin dashboard).
# cfpilot edge deploy --domain <host>

Write-Warning 'This script is deprecated and does not deploy anything.'
Write-Host 'Use: cfpilot edge deploy --domain <host>' -ForegroundColor Yellow
Write-Host 'See CFPilot README / MobiHop docs/DEPLOYMENT.md for the current flow.'
exit 2
