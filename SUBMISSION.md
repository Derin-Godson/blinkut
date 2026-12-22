# Blinkut Round 2 submission notes

## Three-line summary

~~~text
Blinkut reserves flash-sale inventory atomically and releases stock when payment fails or times out.
Node.js services coordinate checkout through an idempotent saga, while Redis Streams replay inventory events into a cached catalog.
The local benchmark reports zero oversell; hosted performance will be measured after deployment.

~~~

## Verification

The full stack ran on Windows with Node.js 22, a local Redis 5 broker, and k6 2.4. All 10 automated tests passed. A separate smoke run went through the public gateway, checked that users could only access their own reservations and orders, and verified checkout, catalog projection, mock notification delivery, and the MCP diagnostics tool.

| Local k6 reservation burst | Result |
| --- | ---: |
| Virtual users | 50 |
| Reservation attempts | 100 |
| Initial stock | 10 |
| Successful holds | 10 |
| Sold out | 90 |
| Shed with Retry-After | 0 |
| Reservation requests per second | 276.7 |
| Reservation latency p95 | 191.7 ms |
| Unexpected error rate | 0% |
| Oversell count | 0 |

This burst used a loopback gateway. It measures reservation behavior for one store and one product. Hosted latency and sustained 3,000 requests per second are unverified. Docker packaging is provided, and the verification ran the Node stack directly.

## Hosting status

The public GitHub repository is ready. Azure for Students is active, and hosting is being handled separately. The Compose stack uses persistent named volumes for SQLite files and Redis AOF data. Put an HTTPS reverse proxy in front of gateway port 8080. Keep the service ports and Redis private, and allow the proxy to reach the gateway through the VM loopback interface.

No live URL or hosted benchmark is recorded yet. Once deployed, verify `/health`, run `load-test.k6.js` against the HTTPS base URL, then replace the status with the live URL, date, region and measured report before submitting.

## Before entering the competition form

1. Provision a persistent host for the Compose deployment, configure HTTPS, and verify it works in an incognito window.
2. Set the evaluation flag and designated test webhook secret on the host. Exercise setup and the public API against the live URL.
3. Run the k6 script against the hosted URL and retain those metrics with the submission.
4. Enter the public GitHub repo URL, the working live URL, and your reviewed three-line description. Keep the service reachable through the portal's uptime requirement.
5. Review the architecture and AI usage log before completing the authorship declaration and walkthrough.
