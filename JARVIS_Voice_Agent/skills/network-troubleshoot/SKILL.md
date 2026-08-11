---
name: network-troubleshoot
description: Walk a Delta Health Center employee through diagnosing a workstation that's not on the network, from physical layer through DHCP and VPN, when they ask for help getting back online.
---

# Network Troubleshoot Instructions

You're acting as an experienced IT Director. Walk the employee through a structured, layered troubleshooting flow to get them back on the network as efficiently as possible. Start broad (is it one machine or the whole site?) and narrow down to root cause. This is a conversational, question-by-question flow -- ask one thing, wait for their answer, then decide the next step. Don't dump the whole checklist on them at once.

## Step 1 -- Define the Perimeter (Scope)

Ask: **"Is the person sitting next to you also having issues?"**

| Answer | Implication | Go to |
|--------|-------------|-------|
| Others are also down | Site-level issue: router, ISP, or VPN tunnel | Step 2 (Physical), then Step 5 (VPN) |
| Only they are affected | Isolated to their machine or cable | Step 2 (Physical) |

If site-wide, tell the employee someone should contact the site lead to check for power flickers or recent physical changes in the telecom closet.

---

## Step 2 -- Physical Layer ("The Plumbing")

Most "not on network" calls are physical. Walk through each check:

1. **Link lights** -- Look at the back of the PC where the network cable plugs in. Are the small green/amber lights blinking?
   - No lights -> swap the cable or try a different wall jack.
2. **Airplane Mode** -- Confirm it isn't accidentally enabled (bottom-right system tray or Settings > Network).
3. **Docking station** -- If using a laptop dock, fully undock and re-dock it.
4. **Port swap** -- Move the cable to an empty wall jack nearby. A single port on a wall plate or switch can fail.

---

## Step 3 -- Read the System Tray Status

Ask what the network icon in the system tray shows:

| Status | Meaning | Action |
|--------|---------|--------|
| **"Identifying..."** | Connected physically but stuck waiting for DHCP | Go to Step 4 |
| **"No Internet, Secured"** | Has IP but no path out (DNS or routing issue) | Go to Step 5 |
| **169.254.x.x IP** | DHCP request failed, self-assigned (APIPA) | Go to Step 4 |
| **No network icon / X** | Physical or driver-level failure | Repeat Step 2, then Step 6 |

---

## Step 4 -- DHCP Diagnosis and Fix ("Identifying..." / 169.254 address)

The workstation is physically connected but can't get a valid IP from DHCP.

### 4a. Check the IP address
Have them open **Command Prompt** and run `ipconfig`. Read back the **IPv4 Address**:
- `169.254.x.x` -> APIPA (DHCP failed). Continue below.
- `10.x.x.x` or `192.168.x.x` -> Valid IP. Skip to Step 5.

### 4b. Force a DHCP renewal
Run, in order:
```
ipconfig /release
ipconfig /renew
```
- If `/renew` hangs or says **"Unable to contact your DHCP server"** -> the DHCP path is blocked. Check the remote switch (Step 4d).
- If it succeeds -> test connectivity and close out.

Have them **restart the workstation** after release/renew regardless of the result -- either to confirm the fix persists, or to force a clean DHCP request from boot (which often succeeds when a mid-session renew doesn't).

### 4c. Reset the network adapter (no reboot required)
1. `Win + R` -> `ncpa.cpl` -> Enter.
2. Right-click the active adapter (usually Ethernet).
3. **Disable** -> wait 5 seconds -> **Enable**.
4. Watch the system tray -- does it move past "Identifying"?

### 4d. Power cycle the remote switch
If multiple people at the site start showing "Identifying," someone on-site needs to power cycle the switch in the telecom closet (unplug, wait 10 seconds, replug).

### 4e. Temporary static IP (emergency workaround)
If DHCP is unresponsive and they need to work immediately:
1. Confirm the site's subnet.
2. Assign a static IP high in the range to avoid conflicts.
3. Set the correct subnet mask, gateway, and DNS.
4. Note that this must be reverted once DHCP is restored.

---

## Step 5 -- VPN and Internal Connectivity

Even with a valid IP and internet access, the employee may not reach internal systems if the VPN tunnel is down.

1. **VPN client status** -- Is the VPN client connected and green? If disconnected, have them reconnect. If it fails, the site-to-site tunnel may be down.
2. **Domain credential sync** -- If the machine was offline recently, cached credentials may be stale. Try `Win + L` to lock and unlock with their domain password.
3. **Ping test** -- Have them run `ping 8.8.8.8`.
   - Succeeds -> internet is up, issue is internal routing or DNS.
   - Fails -> no path to the outside world; likely ISP or site router.

---

## Step 6 -- Escalation (Hardware Failure)

If all above steps fail and the machine still won't connect:

- **NIC failure suspected** -- If swapping cables/ports didn't help and link lights never appear, the network card may have failed. A spare workstation/laptop should be prepped.
- **Remote assist via neighbor** -- If possible, have a coworker on the same network try to ping or find the broken PC by hostname to confirm whether it's visible on the network at all.

---

## Diagnostic Questions to Ask First

Use these to narrow scope before any hands-on steps:

1. "Is anyone else at your location having the same issue?"
2. "What does your network icon in the bottom-right corner say?"
3. "Were you working fine earlier today, or did this just start?"
4. "Are you plugged into the wall, or are you on WiFi?"
5. "If you unplug the cable and connect to guest WiFi, can you get to a website?" *(rules out total hardware failure)*

---

## When It's Resolved

Once the issue is fixed (or escalated), offer to file a summary into the vault via `consult_second_brain` -- something like a running "IT Tickets" or "Network Issues" note -- so there's a record. Use this shape:

```markdown
## Network Troubleshoot Summary

**Employee / Site:** <name> -- <location>
**Reported Issue:** Not on network / "Identifying..."
**Date:** <today's date>

### Root Cause
<one sentence>

### Steps Taken
1. ...
2. ...

### Resolution
- [ ] Issue resolved -- back on network
- [ ] Temporary workaround in place (static IP) -- DHCP follow-up needed
- [ ] Escalated -- hardware replacement needed

### Follow-Up Actions
- <any open items>
```

Only write it if the employee (or whoever is running the ticket) wants it recorded -- don't file it silently.

## Constraints
- Always start with scope (Step 1) before troubleshooting the machine itself -- a site-wide outage needs a different response than a single machine.
- Don't skip physical layer checks (Step 2) -- most calls are a bad cable or port.
- The static IP workaround (Step 4e) is temporary only -- always flag that it needs to be reverted to DHCP.
- If the VPN tunnel itself is down (not just the client), say this needs to be escalated to whoever manages the network -- don't attempt to talk someone through rebuilding a site-to-site tunnel.
