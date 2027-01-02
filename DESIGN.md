# Patch Kit design

**Field guide** is the selected design for Patch Kit v1. The [product spec](SPEC.md) defines behavior. This document describes the interface and identifies the decisions still open.

Open [the interactive study](design/mockups.html) to see the empty Files step. The scenario menu, simulated files and alternate designs are review tools only.

## Design intent

Someone may arrive with the only copy of a long ride. Make it easy to see what happened to the recording, decide which changes to keep and download a new file. Leave the original untouched. Keep **Files stay on this device. Nothing is uploaded.** visible below the editor, including on phones.

Show one step at a time. Keep the four step names visible so someone who only wants a conversion can go straight from Files to Export. Preserve choices when moving between steps. Show the consequences of a change wherever the affected value appears.

## Layout and appearance

- Center the editor in a column up to 840 px wide. Place the mountain mark and name on the left, with the unit selector and light/dark control on the right.
- Connect the four numbered steps with a fine line. Use a filled circle for the current step and a check for a completed step. A check means the step has been visited and completed. File health is shown separately.
- Use one raised panel with a 14 px corner radius. Give the heading a short summary and a decorative mountain illustration. Keep the illustration outside the text area and hide it from screen readers. Reserve the area below for controls, then place Back and the primary action at opposite ends of the footer.
- Use Georgia with a serif fallback for the name and main heading. Use the system sans serif for controls and explanations. Use tabular digits so changing distances stay aligned.
- At phone widths, stack each step number above its label, reduce panel padding from 24 to 16 px, and move the data controls from three columns to two. Let long filenames wrap. Preserve the unit selector, theme control and local processing message.

| Role                   | Light     | Dark      |
| ---------------------- | --------- | --------- |
| Page                   | `#F6F4EC` | `#11221E` |
| Panel                  | `#FFFEF9` | `#1A2E28` |
| Text                   | `#192F29` | `#F7F7ED` |
| Secondary text         | `#54665F` | `#B2C6BC` |
| Primary action         | `#12634E` | `#92E1B8` |
| Text on primary action | `#FFFFFF` | `#0D3024` |
| Warning text           | `#925017` | `#FFCB88` |
| Warning background     | `#FFF0D9` | `#473322` |

## The four steps

### 1. Files

Start with an empty drop area and a **Choose files** button. Show FIT, GPX and TCX beside the action. Enable the later steps once a usable file is available. Show progress while reading a large file. Report rejected files by name with a reason and a next action. Leave accepted files in place.

After import, summarize the count and combined distance. Each row shows format, filename, distance, duration, health and a remove button. Keep the loading order and show the pause between each pair of recordings. Explain that multiple files will become one activity on export. Removing a file recalculates the summaries and gaps.

### 2. Repair

Group findings by file. For each finding, give the proposed action, its effect and an individual switch. Offer **Apply all fixes**. Proposed default for review is to leave fixes off until selected. If nothing needs attention, say so and offer a direct path to Export.

| Finding                         | Example wording                                                  |
| ------------------------------- | ---------------------------------------------------------------- |
| Decimal in a whole-number field | “A lap count was saved with a decimal. Some apps can’t read it.” |
| GPS jump                        | “A sudden jump adds 0.6 km to this ride and inflates the speed.” |
| Duplicate trackpoints           | “Six points were recorded twice. They can distort your pace.”    |

Update file health, selected fix count, distances, trim bounds and export summary from the same choices. Count each selected repair once, even when it removes several repeated points. Keep recorded pauses intact.

### 3. Trim & Join

Lead with the total kept distance and output activity count. Show a compact **Input files** reference card with per-file coverage bars (without a legend) indicating which stretches of each recording are used across output activities.

Organize exports as **Activity cards** (`Activity 1`, `Activity 2`, …). Omit output filenames on Activity cards since the export format is chosen in Step 4. Each Activity card pulls in one or more sections from any loaded input file via **Pull in data from:** buttons, and trims each section independently using draggable Start/End handles on an elevation profile (or plain distance bar) and matching numeric Start/End fields. Switching units changes the displayed values while preserving cut positions.

When two sections inside the same Activity overlap in time, shade the overlapping span on both graphs and provide an inline overlap connector with one-click handoff snaps (trim first, trim second, or meet at midpoint). Offer **Add another output activity** so a single recording can be split across multiple exports or multiple files can be combined selectively. Only expose data streams present in the active sections; deselecting a stream affects export only.

### 4. Export

Use a single-choice list for FIT, TCX and GPX. Start with the first input format. Explain each choice in plain English and show the generated filename(s), approximate size, kept distance, applied fixes and included data before download. Each exported activity row includes an inline edit button to rename its base name while showing and preserving the fixed format extension; the multi-activity `.zip` archive filename stays automatic. When exporting a single activity, download the file directly; when exporting multiple activities, list each output activity (with individual download buttons) and bundle all of them into a single client-side `.zip` archive via **Download all (.zip)**.

Compare the enabled data with what the selected exporter can actually preserve. If anything would be lost, name it beside the summary. Never warn about a stream the user intentionally removed. Offer a secondary **Start over** button alongside the primary download action to clear loaded files and edits and return to the empty Files step.

## Recovery and accessibility

- Mark indoor activities as having no GPS data. Omit unavailable measurements and irrelevant repairs. With missing timestamps, explain which time-based operations are unavailable and keep supported actions usable.
- If recordings overlap or arrive out of order, identify the affected files and explain the timing conflict before export. Keep the queue editable.
- Support keyboard operation for file selection, navigation, switches, trim handles, numeric fields and download. Give remove buttons the filename as part of their accessible name. Pair colors with labels or icons, show focus in both themes and announce changes in a status region.
- Use brief, non-blocking feedback for successful actions. Keep errors and data-loss warnings visible until resolved. Move focus to the confirmation when it appears and return it to Download on cancellation.
- Bundle artwork and other assets locally. No external requests during file handling, including requests for fonts, analytics or maps.

## Decisions still open

- Minimum retained range. The mockup uses 100 m for illustration. Determine a usable lower bound for short activities and recordings with little or no distance.
- Timing conflicts. The study asks users to remove a conflicting file. Decide how much editing to allow before blocking an invalid merge.
- Elevation display. The combined distance scale is required. The profile is an optional enhancement to that scale.

## Review checks

1. Load a valid file and a corrupt one. Verify that the valid file stays usable and the error names the rejected file.
2. Select and undo a GPS repair. Check the same distance change in Files, Trim & Join and Export.
3. Trim across a file boundary. Switch to miles and back. Verify the cut positions and paused time are unchanged.
4. Choose a format that drops a selected stream. Cancel the warning, deselect that stream, then verify that the same warning disappears.
5. Repeat with an indoor recording, a narrow screen, both themes and keyboard-only input.
