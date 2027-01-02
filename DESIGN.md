# Patch Kit design

**Contour** is the design for Patch Kit. The [product spec](SPEC.md) defines behavior. Open the [Contour study in light mode](design/minimal-motion-mockups.html#dir=contour&theme=light) for the visual reference. Its sample data and design controls belong to the study. The editor supports multiple output activities and independent sections beyond the study’s single output.

## Design intent

Someone may arrive with the only copy of a long ride. Make it easy to see what happened to the recording, decide which changes to keep and download a new file. Leave the original untouched. Keep **Files stay on this device. Nothing is uploaded.** visible below the editor, including on phones.

Show one step at a time. Keep the four step names visible so someone who only wants a conversion can go straight from Files to Export. Preserve choices when moving between steps. Show the consequences of a change wherever the affected value appears.

## Layout and appearance

- Center the editor in a column up to 840 px wide. Place the mountain mark and name on the left, with the unit selector and light/dark toggle on the right. Start in light mode and remember explicit theme choices locally.
- Connect the four numbered steps with a dotted route. Fill the path up to the current step and move the marker along the route on navigation. Keep file health separate from step progress.
- Use an opaque panel with a 26 px corner radius over static contour lines. Keep the background and panel still when changing steps to limit rendering work on phones. Lead with the step number and name, heading and summary. Keep Back and the primary action at opposite ends of the footer.
- Place a profile under each filename in Files and Repair. Use a level bar when elevation is unavailable and dim unused sections. Highlight each retained span once, even when multiple activities use it. Keep Trim & Join focused on the individual coverage bars and interactive graphs.
- Use the system sans serif with tabular digits, plus monospace for step numbers, format tags, distances and graph labels.
- On phones, stack step numbers above labels, reduce panel padding, let filenames wrap and move the data controls from three columns to two. Keep all editing controls and the local processing message available.
- Animate the route marker and heading on navigation. In Trim & Join, stagger the summary and Reset together, input files, nearby activity cards, add button, data controls and footer. Keep the last delay below 300 ms and leave the groups still during edits. On the other steps, stagger the first two items. Reveal newly imported profiles once. Keep motion brief and respect reduced motion preferences. Skip the full-screen theme reveal on phones and touch devices.

| Role                   | Light                  | Dark                   |
| ---------------------- | ---------------------- | ---------------------- |
| Page                   | `#F4F2EE`              | `#0F1017`              |
| Panel                  | `#FBFAF9`              | `#1A1B21`              |
| Text                   | `#1C1B22`              | `#ECEBF2`              |
| Secondary text         | `#66636E`              | `#9A97AA`              |
| Primary gradient       | `#D9582B` to `#EC9440` | `#FF9257` to `#FFC46B` |
| Text on primary action | `#FFFFFF`              | `#2A1206`              |
| Success                | `#1F7A5C`              | `#86D4AE`              |
| Warning                | `#A4540C`              | `#FFC27A`              |

## The four steps

### 1. Files

Start with an empty drop area and a **Choose files** button. Show FIT, GPX and TCX above the action. Keep **Review repairs** disabled while the list is empty. Enable the later steps once a usable file is available. Show progress below each incoming filename for large imports and batches. Keep existing files visible. Report rejected files by name with a reason and a next action. Leave accepted files in place.

After import, summarize the count and combined distance. Each row shows format, filename, distance, duration and a remove button. Keep the loading order and show the pause between each pair of recordings. Explain how Trim & Join can combine files or split them into separate activities. Show an issue count only while issues remain. Confirm healthy recordings in the Repair step. Removing a file recalculates the summaries and gaps.

### 2. Repair

Group findings by file. For each finding, give the proposed action, its effect and an individual switch. Offer **Apply all fixes**. Leave optional fixes off until selected. Show required repairs as checked and locked. If nothing needs attention, say so and offer a direct path to Export.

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

Use a three-part radio control for FIT, TCX and GPX. Start with the first input format. Explain the selected format below the control. Show only the filename, approximate size and distance on each activity card. Show any applied fix count in the step summary. Each exported activity row includes an inline edit button to rename its base name while showing and preserving the fixed format extension; the multi-activity `.zip` archive filename stays automatic. When exporting a single activity, download the file directly; when exporting multiple activities, list each output activity (with individual download buttons) and bundle all of them into a single client-side `.zip` archive via **Download all (.zip)**.

Show any data-loss warnings below the output list. Never warn about a stream the user intentionally removed. Keep **Back**, **Start over** and **Download** on one row, with **Start over** beside the download action and separated from **Back**. Starting over clears loaded files and edits and returns to the empty Files step.

## Recovery and accessibility

- Mark indoor activities as having no GPS data. Omit unavailable measurements and irrelevant repairs. With missing timestamps, explain which time-based operations are unavailable and keep supported actions usable.
- If recordings overlap or arrive out of order, identify the affected files and explain the timing conflict before export. Keep the queue editable.
- Support keyboard operation for file selection, navigation, switches, trim handles, numeric fields and download. Give remove buttons the filename as part of their accessible name. Pair colors with labels or icons, show focus in both themes and announce changes in a status region.
- Use brief, non-blocking feedback for successful actions. Keep errors and data-loss warnings visible until resolved. Move focus to the new heading when navigating between steps.
- Bundle artwork and other assets locally. No external requests during file handling, including requests for fonts, analytics or maps.

## Review checks

1. Load a valid file and a corrupt one. Verify that the valid file stays usable and the error names the rejected file.
2. Select and undo a GPS repair. Check the same distance change in Files, Trim & Join and Export.
3. Split one file into two activities and trim each section. Switch to miles and back. Verify that the profiles, cut positions and paused time are unchanged.
4. Choose a format that drops a selected stream. Return to Trim & Join, deselect that stream and verify that the warning disappears on Export.
5. Repeat with an indoor recording, a narrow screen, both themes and keyboard-only input.
