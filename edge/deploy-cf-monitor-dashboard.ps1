# DEPRECATED: legacy Cloudflare deployment entrypoint.
# Legacy Pages dashboard deployment.
# The maintained path is CFPilot: `cfpilot edge deploy` (Worker + same-origin dashboard).
# cfpilot edge deploy --domain <host> --pages-dashboard

Write-Warning 'This script is deprecated and does not deploy anything.'
Write-Host 'Use: cfpilot edge deploy --domain <host> --pages-dashboard' -ForegroundColor Yellow
Write-Host 'See CFPilot README / MobiHop docs/DEPLOYMENT.md for the current flow.'
exit 2
