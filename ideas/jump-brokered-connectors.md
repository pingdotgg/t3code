# Jump-brokered connectors

## Problem

Even with [simple connector onboarding](simple-connector-onboarding.md), every user still signs in to each system, and IT still sets up each vendor.

## Idea

Expose warehouse and CRM data through Jump's own MCP, using connections Jump already holds on its backend. The user signs in to Jump once and gets ticketing, fan, warehouse and CRM tools together.

## Open questions

- Whether Jump already ingests club CRM and warehouse data, or would query it live.
- Per-user permissions: whether actions run as the user or as a club service account.
- This is a Jump platform decision, not an app change.
