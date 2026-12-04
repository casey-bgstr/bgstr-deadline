# After Effects ExtendScript Agent — Master Context Reference

> **Purpose:** This document provides structured, authoritative context for an AI agent specialized in writing Adobe After Effects ExtendScript (`.jsx`). Every section is tagged in XML for precise retrieval and grounding. All information is sourced directly from the official AE Scripting API documentation.

---

<ae_scripting_context>

<language_fundamentals>

## ExtendScript Language

- After Effects scripts use **Adobe ExtendScript** — an extended form of JavaScript conforming to **ECMA-262 3rd Edition**.
- Script files use the **`.jsx`** extension. Files must be UTF-8 encoded.
- ExtendScript is **not** modern ES6+ JavaScript. Features like `let`, `const`, arrow functions, template literals, `Array.forEach`, destructuring, and Promises are **NOT available**.
- Use `var` for all variable declarations.
- Use standard `for` loops (`for (var i = 0; i < n; i++)`) — not `forEach`, `map`, or `filter`.
- String concatenation uses `+`. No template literals.
- The scripting engine is **single-threaded** and synchronous.
- Use `generateRandomNumber()` (AE global) instead of `Math.random()` when setting property values, to avoid a concurrency bug in some AE versions.

### Terminology Note
- **"Attribute"** = a JavaScript object property on a scripting object (e.g., `layer.name`).
- **"Property"** or **"AE property"** = an animatable value within a layer in the After Effects UI (e.g., Position, Opacity, Scale). These are accessed via the `Property` object.

### Scripting Environment
- Scripts share a **global environment**. Variables defined at startup persist for the session.
- Scripts can be run from: **File > Scripts** menu, **File > Scripts > Run Script File**, the command line (`afterfx.exe -r script.jsx`), or **Window** menu (for ScriptUI panel scripts in `ScriptUI Panels/` folder).
- To allow scripts to write files or access the network: **Preferences > General > Allow Scripts To Write Files And Access Network**.
- **Startup scripts** run from the `Scripts/Startup/` folder on launch.
- **Shutdown scripts** run from `Scripts/Shutdown/` on quit.

### ScriptUI Panels
Scripts that provide a dockable UI go in the `ScriptUI Panels/` folder and use `this` to reference the panel:

```javascript
// Dual-mode pattern: works as both a dockable panel and a floating window
function createUI(thisObj) {
    var myPanel = (thisObj instanceof Panel) ? thisObj : new Window("palette", "My Tool", [100, 100, 300, 300]);
    myPanel.add("button", [10, 10, 190, 30], "Do Thing");
    return myPanel;
}
var myPanel = createUI(this);
if (myPanel instanceof Window) {
    myPanel.center();
    myPanel.show();
}
```

### instanceof Behavior
- Use `instanceof` only against the **most specific** class. A `TextLayer` returns `true` for `instanceof TextLayer` but `false` for `instanceof AVLayer` or `instanceof Layer` (base classes behave unexpectedly).
- Some base classes (`Item`, `AVItem`, `FootageSource`) are marked `❌` — `instanceof` will **throw an error**.
- Some base classes (`PropertyBase`, `Layer`) are marked `⚠` — `instanceof` always returns `false`.

</language_fundamentals>

---

<object_hierarchy>

## AE Object Hierarchy

### Project Items
```
Item (❌ base only)
  └── AVItem (❌ base only)
        ├── CompItem        ← app.project.item(n) where item is a composition
        └── FootageItem     ← imported footage files, solids, placeholders
  └── FolderItem            ← project panel folders
```

### Layers
```
PropertyBase (⚠ base only)
  └── PropertyGroup
        └── Layer (⚠ base only)
              ├── AVLayer                ← footage, solid, null, comp layers
              │     ├── ShapeLayer
              │     └── TextLayer
              ├── CameraLayer
              └── LightLayer
```

### Properties
```
PropertyBase (⚠ base only)
  ├── Property        ← leaf animatable value (Position, Opacity, etc.)
  └── PropertyGroup   ← container (Transform, Effects, Masks, etc.)
        └── MaskPropertyGroup
```

### Footage Sources
```
FootageSource (❌ base only)
  ├── FileSource        ← file-based footage
  ├── PlaceholderSource ← placeholders
  └── SolidSource       ← solid colors
```

### Collections
```
Collection (❌ base only)
  ├── ItemCollection    ← app.project.items
  ├── LayerCollection   ← comp.layers
  ├── OMCollection      ← renderQueueItem.outputModules
  └── RQItemCollection  ← app.project.renderQueue.items
```

### Full Object Tree (access path)
```
app                                   ← Application object (global)
  └── app.project                     ← Project object
        ├── app.project.items         ← ItemCollection
        │     └── app.project.item(n) ← CompItem / FootageItem / FolderItem
        │           └── comp.layers   ← LayerCollection
        │                 └── comp.layer(n) ← Layer (AVLayer, TextLayer, etc.)
        │                       └── layer.property("Transform")  ← PropertyGroup
        │                             └── .property("Position")  ← Property
        └── app.project.renderQueue   ← RenderQueue object
              └── renderQueue.item(n) ← RenderQueueItem
                    └── rqItem.outputModules[1] ← OutputModule
```

</object_hierarchy>

---

<global_functions>

## Global Functions (AE-specific)

| Function | Description |
|---|---|
| `clearOutput()` | Clears the Info panel. |
| `write(text)` | Writes to the Info panel (no newline). |
| `writeLn(text)` | Writes to the Info panel (with newline). |
| `isValid(obj)` | Returns `true` if the AE object still exists. Use after `moveTo()` or other invalidating operations. |
| `generateRandomNumber()` | Returns a float in `[0..1]`. Preferred over `Math.random()` for property values. |
| `timeToCurrentFormat(time, fps[, isDuration])` | Converts seconds (float) → timecode string. |
| `currentFormatToTime(formattedTime, fps[, isDuration])` | Converts timecode string → seconds (float). |
| `getEnumAsString(enumValue)` | Returns the string name of an enum value. (Added AE 24.0) |

Also available from ExtendScript: `alert()`, `confirm()`, `prompt()`, `File`, `Folder`, `Socket`.

</global_functions>

---

<application_object>

## Application Object — `app`

The single global entry point. Always available as `app`.

### Key Attributes

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `app.project` | Project | R | The current project. |
| `app.activeViewer` | Viewer \| null | R | The currently focused viewer panel. |
| `app.effects` | Array | R | All installed effects (`displayName`, `matchName`, `category`, `version`). |
| `app.availableGPUAccelTypes` | Array of GpuAccelType | R | Available GPU modes (CUDA, Metal, OPENCL, SOFTWARE). |
| `app.version` | String | R | AE version string. |
| `app.buildName` / `app.buildNumber` | String / Integer | R | Internal build info. |
| `app.disableRendering` | Boolean | R/W | When `true`, disables rendering (like Caps Lock). Added AE 16.0. |
| `app.exitAfterLaunchAndEval` | Boolean | R/W | Windows command-line only: quit AE after running script. |
| `app.exitCode` | Integer | R/W | Error code for command-line scripts. 0 = no error. |

### Key Methods

| Method | Returns | Description |
|---|---|---|
| `app.newProject()` | Project | Creates a new project. |
| `app.open([file])` | Project | Opens a project file. Without arg, shows Open dialog. |
| `app.quit()` | — | Quits AE. |
| `app.purge(PurgeTarget)` | — | Purges memory. PurgeTarget: `DISK_CACHE`, `IMAGE_CACHES`, `UNDO`, `ALL_CACHES`. |
| `app.beginUndoGroup(name)` | — | Starts an undo group. Always pair with `endUndoGroup()`. |
| `app.endUndoGroup()` | — | Ends the undo group. |
| `app.beginSuppressDialogs()` | — | Suppresses UI dialogs. |
| `app.endSuppressDialogs(alert)` | — | Re-enables UI dialogs. `alert`: show suppressed alerts? |
| `app.executeCommand(id)` | — | Executes an AE menu command by ID. |
| `app.findMenuCommandId(str)` | Integer | Finds a menu command ID by name string. |

### Critical Pattern: Undo Groups
**Always** wrap multi-step operations in undo groups so the user can undo the entire script action in one step:
```javascript
app.beginUndoGroup("My Script Operation");
try {
    // ... all your changes ...
} catch (e) {
    alert("Error: " + e.toString());
}
app.endUndoGroup();
```

</application_object>

---

<project_object>

## Project Object — `app.project`

Represents the open After Effects project.

### Key Attributes

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `app.project.activeItem` | Item \| null | R | The single selected item; `null` if none or multiple selected. |
| `app.project.items` | ItemCollection | R | All items in the project. |
| `app.project.numItems` | Integer | R | Total count of all items. |
| `app.project.rootFolder` | FolderItem | R | The virtual root folder of the project panel. |
| `app.project.selection` | Array of Item | R | All selected items in the Project panel. |
| `app.project.renderQueue` | RenderQueue | R | The render queue. |
| `app.project.file` | File \| null | R | The project's file on disk; `null` if unsaved. |
| `app.project.dirty` | Boolean | R | `true` if project has unsaved changes. (Undocumented, added 17.5) |
| `app.project.bitsPerChannel` | Integer | R/W | Color depth: 8, 16, or 32. |
| `app.project.expressionEngine` | String | R/W | `"extendscript"` or `"javascript-1.0"`. Added AE 16.0. |
| `app.project.gpuAccelType` | GpuAccelType | R/W | Current GPU mode. |
| `app.project.workingSpace` | String | R/W | Color profile description string. Set to `""` for None. |
| `app.project.workingGamma` | 2.2 \| 2.4 | R/W | Working gamma (ignored when `workingSpace` is set). |
| `app.project.linearBlending` | Boolean | R/W | Enable linear blending. |
| `app.project.timeDisplayType` | TimeDisplayType | R/W | `FRAMES` or `TIMECODE`. |
| `app.project.feetFramesFilmType` | FeetFramesFilmType | R/W | Film type for feet+frames display. |
| `app.project.displayStartFrame` | Integer | R/W | 0 or 1 — frame count starting value. |

### Key Methods

| Method | Returns | Description |
|---|---|---|
| `app.project.item(index)` | Item | Get item by 1-based index. |
| `app.project.itemByID(id)` | Item | Get item by unique ID. (Added AE 13.0) |
| `app.project.layerByID(id)` | Layer \| null | Get any layer in project by unique ID. (Added AE 22.0) |
| `app.project.importFile(importOptions)` | FootageItem | Import a file using an `ImportOptions` object. |
| `app.project.importFileWithDialog()` | Array of Item \| null | Show the Import File dialog. |
| `app.project.importPlaceholder(name, w, h, fps, dur)` | FootageItem | Create a placeholder footage item. |
| `app.project.save([file])` | — | Save the project. Optional File arg = save to new path. |
| `app.project.close(closeOptions)` | Boolean | Close project. CloseOptions: `DO_NOT_SAVE_CHANGES`, `PROMPT_TO_SAVE_CHANGES`, `SAVE_CHANGES`. |
| `app.project.reduceProject(itemArray)` | Integer | Remove all items except those in array. Returns removed count. |
| `app.project.consolidateFootage()` | Integer | Remove duplicate footage. Returns removed count. |
| `app.project.removeUnusedFootage()` | Integer | Remove unused footage. |
| `app.project.autoFixExpressions(oldText, newText)` | — | Auto-fix broken expressions by text substitution. |
| `app.project.listColorProfiles()` | Array of String | All available color profile description strings. |

### Importing Files
```javascript
// Import a file
var myFile = new File("/path/to/file.mov");
var importOpts = new ImportOptions(myFile);
// importOpts.importAs = ImportAsType.FOOTAGE; // default
// importOpts.importAs = ImportAsType.COMP;
// importOpts.importAs = ImportAsType.COMP_CROPPED_LAYERS;
// importOpts.sequence = true; // for image sequences
var footageItem = app.project.importFile(importOpts);
```

### Iterating All Project Items
```javascript
// Collections are 1-based
for (var i = 1; i <= app.project.numItems; i++) {
    var item = app.project.item(i);
    if (item instanceof CompItem) {
        writeLn("Comp: " + item.name);
    } else if (item instanceof FootageItem) {
        writeLn("Footage: " + item.name);
    }
}
```

</project_object>

---

<compitem_object>

## CompItem Object

Access: `app.project.item(index)` (when the item is a composition).  
CompItem extends AVItem which extends Item — all their attributes are available.

### Key Attributes

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `comp.name` | String | R/W | The composition name. |
| `comp.id` | Integer | R | Unique persistent item ID. |
| `comp.numLayers` | Integer | R | Number of layers in the comp. |
| `comp.layers` | LayerCollection | R | All layers in the comp. |
| `comp.duration` | Float | R/W | Comp duration in seconds. |
| `comp.frameRate` | Float | R/W | Frames per second. |
| `comp.frameDuration` | Float | R/W | Duration of one frame in seconds (1/frameRate). |
| `comp.width` | Integer | R/W | Width in pixels. |
| `comp.height` | Integer | R/W | Height in pixels. |
| `comp.pixelAspect` | Float | R/W | Pixel aspect ratio. |
| `comp.displayStartTime` | Float | R/W | Start timecode in seconds. Min: -10800.0 (AE 17.1+). |
| `comp.displayStartFrame` | Integer | R/W | Start timecode as a frame number. (Added AE 17.1) |
| `comp.workAreaStart` | Float | R/W | Work area start in seconds. |
| `comp.workAreaDuration` | Float | R/W | Work area duration in seconds. |
| `comp.bgColor` | [R,G,B] | R/W | Background color; values 0.0–1.0 per channel. |
| `comp.selectedLayers` | Array of Layer | R | Currently selected layers (0-based array). |
| `comp.selectedProperties` | Array of PropertyBase | R | Currently selected properties (0-based). |
| `comp.activeCamera` | CameraLayer \| null | R | The front-most enabled camera layer. |
| `comp.markerProperty` | PropertyGroup \| null | R | Container for comp markers. (Added AE 14.0) |
| `comp.motionBlur` | Boolean | R/W | Comp-level motion blur toggle. |
| `comp.motionBlurSamplesPerFrame` | Integer (2–64) | R/W | MB samples per frame. |
| `comp.motionBlurAdaptiveSampleLimit` | Integer (16–256) | R/W | Max adaptive MB samples. |
| `comp.shutterAngle` | Integer (0–720) | R/W | Shutter angle for motion blur. |
| `comp.shutterPhase` | Integer (-360–360) | R/W | Shutter phase. |
| `comp.hideShyLayers` | Boolean | R/W | Hide shy layers toggle. |
| `comp.frameBlending` | Boolean | R/W | Frame blending toggle. |
| `comp.draft3d` | Boolean | R/W | Draft 3D mode. |
| `comp.dropFrame` | Boolean | R/W | Drop-frame timecode. |
| `comp.preserveNestedFrameRate` | Boolean | R/W | Preserve frame rate when nested. |
| `comp.preserveNestedResolution` | Boolean | R/W | Preserve resolution when nested. |
| `comp.resolutionFactor` | [x, y] | R/W | Downsample factor. `[1,1]` = full, `[2,2]` = half. |
| `comp.renderer` | String | R/W | Render plugin string. Must be from `comp.renderers`. |
| `comp.renderers` | Array of String | R | Available renderers. |

### Key Methods

| Method | Returns | Description |
|---|---|---|
| `comp.layer(index)` | Layer | Get layer by 1-based index. |
| `comp.layer(name)` | Layer | Get layer by name (first match). |
| `comp.layer(otherLayer, relIndex)` | Layer | Get layer relative to another layer. |
| `comp.duplicate()` | CompItem | Duplicate this composition. |
| `comp.openInViewer()` | Viewer \| null | Open comp in the Composition viewer. |
| `comp.exportAsMotionGraphicsTemplate(overwrite[, path])` | Boolean | Export as `.mogrt`. |
| `comp.openInEssentialGraphics()` | — | Open comp in Essential Graphics panel. |
| `comp.getMotionGraphicsTemplateControllerName(index)` | String | Get EGP property name by index. |
| `comp.setMotionGraphicsControllerName(index, name)` | — | Rename an EGP property. |

### Creating a New Composition
```javascript
// ItemCollection.addComp(name, width, height, pixelAspect, duration, frameRate)
var comp = app.project.items.addComp("My Comp", 1920, 1080, 1.0, 10.0, 29.97);
```

### Iterating Layers
```javascript
var comp = app.project.activeItem;
// Layers are 1-based
for (var i = 1; i <= comp.numLayers; i++) {
    var layer = comp.layer(i);
    writeLn(i + ": " + layer.name);
}
```

</compitem_object>

---

<layer_objects>

## Layer Object (Base Class)

Access: `comp.layer(index)` or `comp.layer("Name")`.  
Layer is a subclass of PropertyGroup, which is a subclass of PropertyBase.

### Key Layer Attributes

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `layer.name` | String | R/W | Layer name. |
| `layer.index` | Integer | R | 1-based position in the layer stack (1 = topmost). |
| `layer.id` | Integer | R | Unique persistent layer ID. (Added AE 22.0) |
| `layer.enabled` | Boolean | R/W | Visibility (eyeball) toggle. |
| `layer.solo` | Boolean | R/W | Solo toggle. |
| `layer.shy` | Boolean | R/W | Shy toggle. |
| `layer.locked` | Boolean | R/W | Lock toggle. |
| `layer.label` | Integer (0–16) | R/W | Label color index. 0 = None. |
| `layer.comment` | String | R/W | Layer comment. |
| `layer.startTime` | Float | R/W | Layer start time in composition seconds. |
| `layer.inPoint` | Float | R/W | Layer in-point in composition seconds. |
| `layer.outPoint` | Float | R/W | Layer out-point in composition seconds. |
| `layer.stretch` | Float | R/W | Time stretch percentage. 100 = normal. |
| `layer.time` | Float | R | Current time in composition seconds. |
| `layer.parent` | Layer \| null | R/W | Parent layer. Setting compensates transforms to prevent jump. |
| `layer.hasVideo` | Boolean | R | `true` if layer has a video switch. |
| `layer.nullLayer` | Boolean | R | `true` if created as a null object. |
| `layer.isNameSet` | Boolean | R | `true` if name was explicitly set (not inherited from source). |
| `layer.containingComp` | CompItem | R | The composition that contains this layer. |
| `layer.marker` | PropertyGroup \| null | R | Layer marker container. |
| `layer.selectedProperties` | Array of PropertyBase | R | Currently selected properties on this layer. |
| `layer.autoOrient` | AutoOrientType | R/W | `ALONG_PATH`, `CAMERA_OR_POINT_OF_INTEREST`, `CHARACTERS_TOWARD_CAMERA`, `NO_AUTO_ORIENT`. |

### Key Layer Methods

| Method | Returns | Description |
|---|---|---|
| `layer.duplicate()` | Layer | Duplicate the layer. |
| `layer.remove()` | — | Delete the layer from the composition. |
| `layer.copyToComp(targetComp)` | — | Copy layer to another composition. |
| `layer.moveBefore(otherLayer)` | — | Move above another layer. |
| `layer.moveAfter(otherLayer)` | — | Move below another layer. |
| `layer.moveToBeginning()` | — | Move to top of stack. |
| `layer.moveToEnd()` | — | Move to bottom of stack. |
| `layer.setParentWithJump([newParent])` | — | Set parent without offsetting child transforms. |
| `layer.activeAtTime(time)` | Boolean | Is this layer active at the given time (seconds)? |
| `layer.applyPreset(file)` | — | Apply an animation preset (.ffx file) to selected layers. |
| `layer.doSceneEditDetection(mode)` | Array of Float | Run scene edit detection. Modes: `MARKERS`, `SPLIT`, `SPLIT_PRECOMP`, `NONE`. (Added AE 22.3) |

---

## AVLayer Object

Extends Layer. Applies to: footage layers, solid layers, comp layers, text layers, null layers, shape layers.

### Additional AVLayer Attributes

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `layer.source` | AVItem | R | The source footage or comp for this layer. |
| `layer.width` / `layer.height` | Float | R | Layer dimensions in pixels. |
| `layer.adjustmentLayer` | Boolean | R/W | Toggle adjustment layer. |
| `layer.guideLayer` | Boolean | R/W | Toggle guide layer. |
| `layer.threeDLayer` | Boolean | R/W | Toggle 3D layer. |
| `layer.motionBlur` | Boolean | R/W | Per-layer motion blur toggle. |
| `layer.effectsActive` | Boolean | R/W | Toggle the layer's effects (the `<f>` switch). |
| `layer.frameBlendingType` | FrameBlendingType | R/W | `FRAME_MIX`, `PIXEL_MOTION`, `NO_FRAME_BLEND`. |
| `layer.collapseTransformation` | Boolean | R/W | Collapse transformations (continuously rasterize). |
| `layer.canSetCollapseTransformation` | Boolean | R | Whether collapse transformation can be set. |
| `layer.audioEnabled` | Boolean | R/W | Layer audio toggle. |
| `layer.audioActive` | Boolean | R | Is audio active right now? |
| `layer.hasAudio` | Boolean | R | Does layer contain audio? |
| `layer.hasTrackMatte` | Boolean | R | Does layer have a track matte? |
| `layer.isTrackMatte` | Boolean | R | Is this layer being used as a track matte? |
| `layer.trackMatteLayer` | AVLayer \| null | R | The layer serving as this layer's matte. |
| `layer.trackMatteType` | TrackMatteType | R/W | `ALPHA`, `ALPHA_INVERTED`, `LUMA`, `LUMA_INVERTED`, `NO_TRACK_MATTE`. |
| `layer.blendingMode` | BlendingMode | R/W | Layer blending mode enum (NORMAL, MULTIPLY, SCREEN, etc.). |
| `layer.quality` | LayerQuality | R/W | `BEST`, `DRAFT`, `WIREFRAME`. |
| `layer.samplingQuality` | LayerSamplingQuality | R/W | `BILINEAR`, `BICUBIC`. |
| `layer.timeRemapEnabled` | Boolean | R/W | Enable time remapping. |
| `layer.canSetTimeRemapEnabled` | Boolean | R | Can time remapping be enabled? |
| `layer.isNameFromSource` | Boolean | R | `true` if `layer.name` == `layer.source.name`. |
| `layer.environmentLayer` | Boolean | R/W | Ray-traced 3D environment layer. |

### Additional AVLayer Methods

| Method | Returns | Description |
|---|---|---|
| `layer.replaceSource(newSource, fixExpressions)` | — | Replace the layer's source footage. |
| `layer.openInViewer()` | Viewer \| null | Open layer in Layer panel. |
| `layer.setTrackMatte(matteLayer, type)` | — | Set track matte. Pass `null` as matteLayer to remove. (Added AE 23.0) |
| `layer.removeTrackMatte()` | — | Remove track matte, preserve type. (Added AE 23.0) |
| `layer.sourceRectAtTime(time, extents)` | {top, left, width, height} | Get layer bounds at a time. Useful for text/shape alignment. |
| `layer.sourcePointToComp(point)` | [x, y] | Convert layer coords to comp coords. |
| `layer.compPointToSource(point)` | [x, y] | Convert comp coords to layer coords. |
| `layer.calculateTransformFromPoints(tl, tr, br)` | Object | Calculate transforms from three 3D points. |
| `layer.addToMotionGraphicsTemplate(comp)` | Boolean | Add layer to EGP as media replacement. (Added AE 18.0) |
| `layer.canAddToMotionGraphicsTemplate(comp)` | Boolean | Test if layer can be added to EGP. |

### LayerCollection Methods (comp.layers)

| Method | Returns | Description |
|---|---|---|
| `layers.add(avItem[, duration])` | AVLayer | Add a footage/comp item as a layer. |
| `layers.addNull([duration])` | AVLayer | Add a null object layer. |
| `layers.addSolid(color, name, width, height, pixelAspect[, duration])` | AVLayer | Add a solid layer. Color = [R,G,B] 0.0–1.0. |
| `layers.addText([sourceText])` | TextLayer | Add a text layer. |
| `layers.addCamera(name, centerPoint)` | CameraLayer | Add a camera layer. |
| `layers.addLight(name, centerPoint)` | LightLayer | Add a light layer. |
| `layers.addShape()` | ShapeLayer | Add a shape layer. |
| `layers.byName(name)` | Layer | Get layer by name (first match). |
| `layers.precompose(layerIndices, name[, moveAll])` | CompItem | Pre-compose specified layers. |

### Adding Layers — Common Patterns
```javascript
var comp = app.project.activeItem;

// Add a solid
var solid = comp.layers.addSolid([1, 0, 0], "Red Solid", 1920, 1080, 1.0);

// Add a null
var nullLayer = comp.layers.addNull(comp.duration);

// Add a text layer
var textLayer = comp.layers.addText("Hello World");

// Add footage to a comp
var footage = app.project.item(2); // must be a FootageItem or CompItem
var footageLayer = comp.layers.add(footage);

// Pre-compose layers 1 and 2
var newComp = comp.layers.precompose([1, 2], "PreComp", true);
```

---

## TextLayer Object

Extends AVLayer. Specific to text layers.

### Text Layer AE Properties
Access the source text and animator properties through the property system:

```javascript
var textLayer = comp.layers.addText("Hello");
// Access the Source Text property
var sourceTextProp = textLayer.property("Source Text"); // or textLayer.text.sourceText
sourceTextProp.setValue("New Text");

// Access TextDocument for styling
var td = sourceTextProp.value; // returns a TextDocument object
td.fontSize = 72;
td.font = "Arial-BoldMT";
td.fillColor = [1, 0, 0]; // RGB 0.0-1.0
td.justification = ParagraphJustification.CENTER_JUSTIFY;
sourceTextProp.setValue(td);
```

### TextDocument Key Attributes
(These are attributes of the `TextDocument` object returned by `sourceTextProp.value`)

| Attribute | Type | Description |
|---|---|---|
| `td.text` | String | The actual text string. |
| `td.font` | String | PostScript font name (e.g., `"Arial-BoldMT"`). |
| `td.fontSize` | Float | Font size in pixels. |
| `td.fillColor` | [R,G,B] | Fill color, 0.0–1.0 per channel. |
| `td.strokeColor` | [R,G,B] | Stroke color, 0.0–1.0 per channel. |
| `td.strokeWidth` | Float | Stroke width in pixels. |
| `td.applyFill` | Boolean | Enable fill. |
| `td.applyStroke` | Boolean | Enable stroke. |
| `td.tracking` | Float | Tracking (letter spacing). |
| `td.leading` | Float | Leading (line spacing). |
| `td.baselineShift` | Float | Baseline shift. |
| `td.justification` | ParagraphJustification | `LEFT_JUSTIFY`, `CENTER_JUSTIFY`, `RIGHT_JUSTIFY`, `FULL_JUSTIFY_LASTLINE_LEFT`, etc. |
| `td.boxText` | Boolean | `true` if paragraph (box) text; `false` if point text. |
| `td.boxTextSize` | [w, h] | Box text dimensions. |
| `td.allCaps` | Boolean | All caps. |
| `td.smallCaps` | Boolean | Small caps. |
| `td.superscript` | Boolean | Superscript. |
| `td.subscript` | Boolean | Subscript. |
| `td.fauxBold` | Boolean | Faux bold. |
| `td.fauxItalic` | Boolean | Faux italic. |

---

## ShapeLayer Object

Extends AVLayer. Shape layers are created with `comp.layers.addShape()`.  
Shape content (paths, fills, strokes, groups) is accessed through the AE property system as `PropertyGroup` objects under the "Contents" group.

```javascript
var shapeLayer = comp.layers.addShape();
var contents = shapeLayer.property("Contents");

// Add a rectangle group
var rectGroup = contents.addProperty("ADBE Vector Group");
rectGroup.name = "Rectangle 1";
var rectShape = rectGroup.property("Contents").addProperty("ADBE Vector Shape - Rect");

// Add a fill
var fill = rectGroup.property("Contents").addProperty("ADBE Vector Graphic - Fill");
fill.property("Color").setValue([1, 0, 0]); // Red

// Add a stroke
var stroke = rectGroup.property("Contents").addProperty("ADBE Vector Graphic - Stroke");
stroke.property("Stroke Width").setValue(5);
```

</layer_objects>

---

<property_system>

## Property System

Properties and property groups are accessed via the `property()` method or by shorthand names. The `Property` object contains the value, keyframes, and expression data for one animatable AE property.

### Accessing Properties

```javascript
var layer = comp.layer(1);

// Method 1: by property name string
var pos = layer.property("Position");
var opacity = layer.property("Opacity");

// Method 2: by match name (most reliable, language-independent)
var pos = layer.property("ADBE Position");

// Method 3: shorthand on AVLayer (common transforms)
var pos = layer.transform.position;      // NOT recommended — use property() instead
// Actually access via:
var transform = layer.property("Transform");
var pos = transform.property("Position");
var opacity = transform.property("Opacity");
var scale = transform.property("Scale");
var rotation = transform.property("Rotation");
var anchorPoint = transform.property("Anchor Point");

// Effects
var effect = layer.property("Effects").property("My Effect Name");
var slider = effect.property("Slider");
```

### Property Value Types (propertyValueType)

| Enum | JS Type | Example Properties |
|---|---|---|
| `PropertyValueType.NO_VALUE` | — | — |
| `PropertyValueType.ThreeD_SPATIAL` | [x, y, z] | Position (3D) |
| `PropertyValueType.ThreeD` | [x, y, z] | Scale (3D), Orientation |
| `PropertyValueType.TwoD_SPATIAL` | [x, y] | Position (2D) |
| `PropertyValueType.TwoD` | [x, y] | Scale (2D) |
| `PropertyValueType.OneD` | Number | Opacity, Rotation, Slider |
| `PropertyValueType.COLOR` | [r, g, b, a] | Color controls (0.0–1.0) |
| `PropertyValueType.CUSTOM_VALUE` | — | — |
| `PropertyValueType.MARKER` | MarkerValue | Markers |
| `PropertyValueType.LAYER_INDEX` | Integer | Layer index controls |
| `PropertyValueType.MASK_INDEX` | Integer | Mask index controls |
| `PropertyValueType.SHAPE` | Shape | Mask paths |
| `PropertyValueType.TEXT_DOCUMENT` | TextDocument | Source Text |

### Key Property Attributes

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `prop.value` | varies | R | Current value at current time. |
| `prop.numKeys` | Integer | R | Number of keyframes. 0 = no keyframes. |
| `prop.expression` | String | R/W | Expression string. Set to `""` to clear. |
| `prop.expressionEnabled` | Boolean | R/W | Toggle expression on/off. |
| `prop.expressionError` | String | R | Error message from last expression evaluation. |
| `prop.canSetExpression` | Boolean | R | Can an expression be applied to this property? |
| `prop.canVaryOverTime` | Boolean | R | Can this property be keyframed? |
| `prop.isTimeVarying` | Boolean | R | Has keyframes or enabled expression? |
| `prop.isSpatial` | Boolean | R | Is this a spatial property (has Bezier handles in comp)? |
| `prop.propertyValueType` | PropertyValueType | R | The type of value this property holds. |
| `prop.hasMin` / `prop.hasMax` | Boolean | R | Whether there are min/max constraints. |
| `prop.minValue` / `prop.maxValue` | Number | R | Min/max value (only if hasMin/hasMax). |
| `prop.isDropdownEffect` | Boolean | R | Is this a Dropdown Menu Control's menu? (Added AE 17.0.1) |
| `prop.isSeparationLeader` | Boolean | R | Multi-dimensional prop that can be split (e.g., Position). |
| `prop.isSeparationFollower` | Boolean | R | A separated dimension (e.g., X Position). |
| `prop.dimensionsSeparated` | Boolean | R/W | Are dimensions separated for this prop? |
| `prop.alternateSource` | AVItem \| null | R | Alternate source for media replacement EGP property. |
| `prop.essentialPropertySource` | Property \| AVLayer \| null | R | Source property for EGP essential properties. |

### Key Property Methods

| Method | Returns | Description |
|---|---|---|
| `prop.setValue(value)` | — | Set a static value. |
| `prop.valueAtTime(time, preExpression)` | varies | Get value at a time. `preExpression=true` = ignore expression. |
| `prop.setValueAtTime(time, value)` | — | Set a keyframe at a specific time (seconds). |
| `prop.setValuesAtTimes(timesArray, valuesArray)` | — | Set multiple keyframes at once. |
| `prop.keyTime(keyIndex)` | Float | Get time of a keyframe (1-based index). |
| `prop.keyValue(keyIndex)` | varies | Get value of a keyframe (1-based index). |
| `prop.setValueAtKey(keyIndex, value)` | — | Change the value of an existing keyframe. |
| `prop.nearestKeyIndex(time)` | Integer | Get index of keyframe nearest to a time. |
| `prop.keyInInterpolationType(keyIndex)` | KeyframeInterpolationType | Get in-interpolation type. |
| `prop.keyOutInterpolationType(keyIndex)` | KeyframeInterpolationType | Get out-interpolation type. |
| `prop.setInterpolationTypeAtKey(keyIndex, inType, outType)` | — | Set interpolation type at keyframe. |
| `prop.keyInTemporalEase(keyIndex)` | [KeyframeEase] | Get in-ease values. |
| `prop.keyOutTemporalEase(keyIndex)` | [KeyframeEase] | Get out-ease values. |
| `prop.setTemporalEaseAtKey(keyIndex, inEase, outEase)` | — | Set temporal ease at keyframe. |
| `prop.keyInSpatialTangent(keyIndex)` | [x,y,z] | Get in-spatial tangent vector. |
| `prop.keyOutSpatialTangent(keyIndex)` | [x,y,z] | Get out-spatial tangent vector. |
| `prop.setSpatialTangentsAtKey(keyIndex, inTan, outTan)` | — | Set spatial tangents at keyframe. |
| `prop.removeKey(keyIndex)` | — | Delete a keyframe. |
| `prop.addToMotionGraphicsTemplate(comp)` | Boolean | Add property to EGP. |
| `prop.addToMotionGraphicsTemplateAs(comp, name)` | Boolean | Add property to EGP with a custom name. |
| `prop.setPropertyParameters(items)` | Property | Set dropdown items for a Dropdown Menu Control. |
| `prop.getSeparationFollower(dim)` | Property | Get a separated dimension property (0=X, 1=Y, 2=Z). |

### Keyframe Interpolation Types
```javascript
KeyframeInterpolationType.LINEAR
KeyframeInterpolationType.BEZIER
KeyframeInterpolationType.HOLD
```

### Setting Ease (Easy Ease)
```javascript
var prop = layer.transform.property("Opacity");
prop.setValueAtTime(0, 0);
prop.setValueAtTime(1, 100);

// Apply Easy Ease — KeyframeEase(speed, influence)
var ease = new KeyframeEase(0, 33.33); // speed=0, influence=33.33%
prop.setTemporalEaseAtKey(1, [ease], [ease]);
prop.setTemporalEaseAtKey(2, [ease], [ease]);
```

### Working with Expressions
```javascript
var pos = layer.property("Transform").property("Position");
if (pos.canSetExpression) {
    pos.expression = "wiggle(2, 50)"; // enables expression automatically
    pos.expressionEnabled = true;
    // To disable (keep expression string but turn off):
    pos.expressionEnabled = false;
    // To clear entirely:
    pos.expression = "";
}
```

### PropertyGroup Methods

| Method | Returns | Description |
|---|---|---|
| `group.property(index)` | PropertyBase | Get child property by 1-based index. |
| `group.property(name)` | PropertyBase | Get child property by name or match name. |
| `group.numProperties` | Integer | Number of direct children. |
| `group.addProperty(name)` | PropertyBase | Add a property to the group (by name or match name). Used for effects and shape contents. |
| `group.canAddProperty(name)` | Boolean | Test if a property can be added. |

### PropertyBase (Shared by Property and PropertyGroup)

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `prop.name` | String | R/W | Display name. |
| `prop.matchName` | String | R | Internal name (language-independent, stable). |
| `prop.propertyIndex` | Integer | R | 1-based index among siblings. |
| `prop.propertyDepth` | Integer | R | Depth in the property hierarchy. |
| `prop.parentProperty` | PropertyGroup | R | The parent group. |
| `prop.isModified` | Boolean | R | Has been changed from default. |
| `prop.canSetEnabled` | Boolean | R | Can the enabled state be toggled? |
| `prop.enabled` | Boolean | R/W | Enable/disable the property. |
| `prop.active` | Boolean | R | Is the property active at the current comp time? |
| `prop.elided` | Boolean | R | Hidden due to composition settings. |
| `prop.isEffect` | Boolean | R | Is this property an effect? |
| `prop.isMask` | Boolean | R | Is this property a mask? |
| `prop.selected` | Boolean | R/W | Is selected in the Timeline panel. |
| `prop.propertyType` | PropertyType | R | `PROPERTY`, `INDEXED_GROUP`, `NAMED_GROUP`. |

| Method | Returns | Description |
|---|---|---|
| `prop.moveTo(newIndex)` | — | Reorder the property within its group. Note: invalidates references. |
| `prop.duplicate()` | PropertyBase | Duplicate the property or group. |
| `prop.remove()` | — | Delete the property (only for properties that can be removed). |

</property_system>

---

<effects_system>

## Effects

Effects are accessed as a `PropertyGroup` named `"Effects"` on AVLayers.

### Applying an Effect
```javascript
var layer = comp.layer(1);
var effects = layer.property("Effects");

// Apply by match name (preferred — language-independent)
var blur = effects.addProperty("ADBE Gaussian Blur 2");

// Apply by display name (locale-dependent — avoid)
// var blur = effects.addProperty("Gaussian Blur");

// Set effect property values
blur.property("Blurriness").setValue(20);
blur.property("Blur Dimensions").setValue(1); // 1=Horizontal and Vertical

// Apply a Levels effect
var levels = effects.addProperty("ADBE Levels2");
```

### Accessing an Existing Effect
```javascript
var layer = comp.layer(1);
// By name
var myEffect = layer.property("Effects").property("Gaussian Blur");
// By index
var firstEffect = layer.property("Effects").property(1);
```

### Finding Effect Match Names
```javascript
// List all installed effects and their matchNames
for (var i = 0; i < app.effects.length; i++) {
    var e = app.effects[i];
    writeLn(e.displayName + " | " + e.matchName + " | " + e.category);
}
```

### Common Effect Match Names
| Display Name | Match Name |
|---|---|
| Gaussian Blur | `ADBE Gaussian Blur 2` |
| Fast Box Blur | `ADBE Box Blur2` |
| Levels | `ADBE Levels2` |
| Curves | `ADBE CurvesCustom` |
| Hue/Saturation | `ADBE HUE SATURATION` |
| Color Balance | `ADBE Color Balance (HLS)` |
| Glow | `ADBE Glow` |
| Drop Shadow | `ADBE Drop Shadow` |
| Stroke | `ADBE Stroke` |
| Trim Paths | `ADBE Vector Filter - Trim` |
| Fill | `ADBE Fill` |
| Tint | `ADBE Tint` |
| Slider Control | `ADBE Slider Control` |
| Checkbox Control | `ADBE Checkbox Control` |
| Color Control | `ADBE Color Control` |
| Point Control | `ADBE Point Control` |
| Dropdown Menu Control | `ADBE Dropdown Control` |
| Null Control | `ADBE Null Control` |
| Text Selector (for animators) | — |

</effects_system>

---

<masks_system>

## Masks

Masks are a `PropertyGroup` named `"Masks"` on AVLayers.

```javascript
var layer = comp.layer(1);
var masks = layer.property("Mask");

// Add a new mask
var newMask = masks.addProperty("Mask");
newMask.name = "My Mask";

// Set mask mode
newMask.property("Mask Mode").setValue(MaskMode.ADD);

// Set the mask path (Shape object)
var maskPath = newMask.property("Mask Path");
var shape = maskPath.value; // gets current Shape

// Create a shape with custom vertices
var newShape = new Shape();
newShape.vertices = [[0, 0], [100, 0], [100, 100], [0, 100]];
newShape.inTangents = [[0, 0], [0, 0], [0, 0], [0, 0]];
newShape.outTangents = [[0, 0], [0, 0], [0, 0], [0, 0]];
newShape.closed = true;
maskPath.setValue(newShape);

// Set feather and opacity
newMask.property("Mask Feather").setValue([10, 10]);
newMask.property("Mask Opacity").setValue(100);
newMask.property("Mask Expansion").setValue(0);
```

### MaskPropertyGroup Specific Attributes
| Attribute | Type | R/W | Description |
|---|---|---|---|
| `mask.maskMode` | MaskMode | R/W | `NONE`, `ADD`, `SUBTRACT`, `INTERSECT`, `LIGHTEN`, `DARKEN`, `DIFFERENCE`. |
| `mask.inverted` | Boolean | R/W | Invert the mask. |
| `mask.rotoBezier` | Boolean | R/W | Use RotoBezier. |
| `mask.maskMotionBlur` | MaskMotionBlur | R/W | `SAME_AS_LAYER`, `ON`, `OFF`. |
| `mask.locked` | Boolean | R/W | Lock the mask. |
| `mask.color` | [R,G,B] | R/W | Mask outline color in the UI. |

</masks_system>

---

<markers_system>

## Markers

Comp markers are accessed via `comp.markerProperty`.  
Layer markers are accessed via `layer.marker`.

```javascript
// Create a comp marker
var marker = new MarkerValue("Marker Label");
marker.duration = 2.0;          // duration in seconds
marker.comment = "My comment";
marker.chapter = "Chapter 1";
marker.url = "https://example.com";
marker.frameTarget = "targetName";
marker.cuePointName = "CuePoint1";
marker.eventCuePoint = false;

comp.markerProperty.setValueAtTime(1.0, marker); // add at 1 second

// Iterate comp markers
var markerGroup = comp.markerProperty;
for (var i = 1; i <= markerGroup.numKeys; i++) {
    var t = markerGroup.keyTime(i);
    var mv = markerGroup.keyValue(i);
    writeLn("Marker at " + t + "s: " + mv.comment);
}
```

</markers_system>

---

<render_queue>

## Render Queue

### Key Objects

| Object | Access | Description |
|---|---|---|
| `RenderQueue` | `app.project.renderQueue` | The project's render queue. |
| `RenderQueueItem` | `renderQueue.item(n)` | A single render queue entry (1-based). |
| `OutputModule` | `rqItem.outputModules[1]` | Output module (1-based array). |

### RenderQueue Attributes & Methods
```javascript
var rq = app.project.renderQueue;
rq.numItems;        // Integer: number of items in queue
rq.item(n);         // Get item by 1-based index
rq.items;           // RQItemCollection
rq.render();        // Start rendering all queued items
rq.pauseRendering(true/false); // Pause/resume
rq.canQueueInAME;   // Boolean: can send to Adobe Media Encoder?
rq.queueInAME(true); // Send to AME (true = render immediately)
```

### Adding a Comp to the Render Queue
```javascript
var comp = app.project.activeItem;
var rqItem = app.project.renderQueue.items.add(comp);

// Set render settings
rqItem.applyTemplate("Best Settings"); // apply a named template

// Configure output module
var om = rqItem.outputModules[1];
om.applyTemplate("Lossless");
// or set output file path:
om.file = new File("/path/to/output/myRender.mov");
```

### RenderQueueItem Attributes
| Attribute | Type | R/W | Description |
|---|---|---|---|
| `rqItem.comp` | CompItem | R | The composition being rendered. |
| `rqItem.status` | RQItemStatus | R | `QUEUED`, `UNQUEUED`, `RENDERING`, `USER_STOPPED`, `ERR_STOPPED`, `DONE`. |
| `rqItem.startTime` / `.stopTime` | Float | R | Render time range in seconds. |
| `rqItem.numOutputModules` | Integer | R | Number of output modules. |
| `rqItem.outputModules` | OMCollection | R | Output module collection. |
| `rqItem.timeSpanStart` | Float | R/W | Work area start override. |
| `rqItem.timeSpanDuration` | Float | R/W | Work area duration override. |
| `rqItem.frameRate` | Float | R/W | Frame rate override. |
| `rqItem.skipFrames` | Integer | R/W | Skip N frames between renders. |
| `rqItem.logType` | LogType | R/W | `ERRORS_ONLY`, `ERRORS_AND_SETTINGS`, `ERRORS_AND_PER_FRAME_INFO`. |
| `rqItem.onStatusChanged` | String | R/W | Script to call when status changes. |
| `rqItem.onError` | String | R/W | Script to call on error. |

### OutputModule Attributes
| Attribute | Type | R/W | Description |
|---|---|---|---|
| `om.file` | File | R/W | Output file path. |
| `om.postRenderAction` | PostRenderAction | R/W | `NONE`, `IMPORT`, `IMPORT_AND_REPLACE_USAGE`, `SET_PROXY`. |
| `om.includeSourceXMP` | Boolean | R/W | Include source XMP. |

</render_queue>

---

<item_object>

## Item Object (Base for all Project Panel Items)

All items (CompItem, FootageItem, FolderItem) share these attributes:

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `item.id` | Integer | R | Unique persistent item ID. |
| `item.name` | String | R/W | Item name as shown in Project panel. |
| `item.typeName` | String | R | Human-readable type string. |
| `item.comment` | String | R/W | User comment on the item. |
| `item.label` | Integer | R/W | Label color index (0–16). |
| `item.parentFolder` | FolderItem | R/W | Parent folder in Project panel. |
| `item.selected` | Boolean | R/W | Whether item is selected in Project panel. |

### FolderItem

```javascript
// Create a folder
var folder = app.project.items.addFolder("My Folder");

// Move an item into a folder
footageItem.parentFolder = folder;

// Iterate folder contents
for (var i = 1; i <= folder.numItems; i++) {
    writeLn(folder.item(i).name);
}
```

### FootageItem

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `footage.file` | File \| null | R | Source file (if FileSource). |
| `footage.mainSource` | FootageSource | R | The FootageSource (FileSource, SolidSource, PlaceholderSource). |
| `footage.hasVideo` / `footage.hasAudio` | Boolean | R | Whether footage has video/audio. |
| `footage.width` / `footage.height` | Integer | R | Dimensions. |
| `footage.duration` | Float | R | Duration in seconds. |
| `footage.frameRate` | Float | R | Frame rate. |
| `footage.pixelAspect` | Float | R | Pixel aspect ratio. |

### AVItem (Base for CompItem and FootageItem)

| Attribute | Type | R/W | Description |
|---|---|---|---|
| `avItem.duration` | Float | R/W | Duration in seconds. |
| `avItem.frameRate` | Float | R/W | Frames per second. |
| `avItem.width` / `avItem.height` | Integer | R/W | Pixel dimensions. |
| `avItem.pixelAspect` | Float | R/W | Pixel aspect ratio. |
| `avItem.hasVideo` / `avItem.hasAudio` | Boolean | R | Whether item has video/audio. |
| `avItem.usedIn` | Array of CompItem | R | All comps that use this item. |
| `avItem.useProxy` | Boolean | R/W | Whether proxy is being used. |
| `avItem.proxySource` | FootageSource \| null | R | Proxy source if set. |

</item_object>

---

<import_options>

## ImportOptions Object

Used to specify how files are imported via `app.project.importFile()`.

```javascript
// Basic import
var file = new File("/path/to/file.psd");
var opts = new ImportOptions(file);

// ImportAsType values:
// ImportAsType.FOOTAGE     — default, import as footage
// ImportAsType.COMP        — import layered file as comp (retains layer sizes)
// ImportAsType.COMP_CROPPED_LAYERS — import as comp (crop to comp size)
// ImportAsType.PROJECT     — import an .aep file as a project

opts.importAs = ImportAsType.COMP;
opts.sequence = false;  // true for image sequence
opts.forceAlphaLabel = false; // force alpha interpretation

var item = app.project.importFile(opts);
```

</import_options>

---

<enumerations>

## Key Enumerations

### BlendingMode
`BlendingMode.NORMAL`, `MULTIPLY`, `SCREEN`, `OVERLAY`, `DARKEN`, `LIGHTEN`, `COLOR_DODGE`, `COLOR_BURN`, `HARD_LIGHT`, `SOFT_LIGHT`, `DIFFERENCE`, `EXCLUSION`, `HUE`, `SATURATION`, `COLOR`, `LUMINOSITY`, `ADD`, `SUBTRACT`, `DIVIDE`, `DISSOLVE`, `DANCING_DISSOLVE`, `LINEAR_BURN`, `LINEAR_DODGE`, `LINEAR_LIGHT`, `VIVID_LIGHT`, `PIN_LIGHT`, `HARD_MIX`, `DARKER_COLOR`, `LIGHTER_COLOR`, `CLASSIC_DIFFERENCE`, `CLASSIC_COLOR_BURN`, `CLASSIC_COLOR_DODGE`, `ALPHA_ADD`, `LUMINESCENT_PREMUL`, `STENCIL_ALPHA`, `STENCIL_LUMA`, `SILHOUETTE_LUMA`, `SILHOUETE_ALPHA` *(note typo — missing T)*

### TrackMatteType
`TrackMatteType.NO_TRACK_MATTE`, `ALPHA`, `ALPHA_INVERTED`, `LUMA`, `LUMA_INVERTED`

### LayerQuality
`LayerQuality.BEST`, `DRAFT`, `WIREFRAME`

### LayerSamplingQuality
`LayerSamplingQuality.BILINEAR`, `BICUBIC`

### AutoOrientType
`AutoOrientType.NO_AUTO_ORIENT`, `ALONG_PATH`, `CAMERA_OR_POINT_OF_INTEREST`, `CHARACTERS_TOWARD_CAMERA`

### FrameBlendingType
`FrameBlendingType.NO_FRAME_BLEND`, `FRAME_MIX`, `PIXEL_MOTION`

### MaskMode
`MaskMode.NONE`, `ADD`, `SUBTRACT`, `INTERSECT`, `LIGHTEN`, `DARKEN`, `DIFFERENCE`

### KeyframeInterpolationType
`KeyframeInterpolationType.LINEAR`, `BEZIER`, `HOLD`

### ParagraphJustification
`ParagraphJustification.LEFT_JUSTIFY`, `CENTER_JUSTIFY`, `RIGHT_JUSTIFY`, `FULL_JUSTIFY_LASTLINE_LEFT`, `FULL_JUSTIFY_LASTLINE_RIGHT`, `FULL_JUSTIFY_LASTLINE_CENTER`, `FULL_JUSTIFY`

### GpuAccelType
`GpuAccelType.CUDA`, `METAL`, `OPENCL`, `SOFTWARE`

### ImportAsType
`ImportAsType.FOOTAGE`, `COMP`, `COMP_CROPPED_LAYERS`, `PROJECT`

### RQItemStatus
`RQItemStatus.QUEUED`, `UNQUEUED`, `RENDERING`, `USER_STOPPED`, `ERR_STOPPED`, `DONE`

### PostRenderAction
`PostRenderAction.NONE`, `IMPORT`, `IMPORT_AND_REPLACE_USAGE`, `SET_PROXY`

### CloseOptions
`CloseOptions.DO_NOT_SAVE_CHANGES`, `PROMPT_TO_SAVE_CHANGES`, `SAVE_CHANGES`

### TimeDisplayType
`TimeDisplayType.FRAMES`, `TIMECODE`

### PurgeTarget
`PurgeTarget.ALL_CACHES`, `DISK_CACHE`, `IMAGE_CACHES`, `UNDO`

### PropertyType
`PropertyType.PROPERTY`, `INDEXED_GROUP`, `NAMED_GROUP`

### MaskMotionBlur
`MaskMotionBlur.SAME_AS_LAYER`, `ON`, `OFF`

### SceneEditDetectionMode
`SceneEditDetectionMode.MARKERS`, `SPLIT`, `SPLIT_PRECOMP`, `NONE`

</enumerations>

---

<common_match_names>

## Common AE Property Match Names

Use match names when getting/setting properties by name — they are stable across all languages.

### Layer-Level Groups
| Display Name | Match Name |
|---|---|
| Marker | `ADBE Marker` |
| Time Remap | `ADBE Time Remapping` |
| Masks | `ADBE Mask Parade` |
| Effects | `ADBE Effect Parade` |
| Transform | `ADBE Transform Group` |
| Layer Styles | `ADBE Layer Styles` |
| Material Options | `ADBE Material Options Group` |
| Audio | `ADBE Audio Group` |
| Essential Property | `ADBE Layer Overrides` |

### Transform Properties
| Display Name | Match Name |
|---|---|
| Anchor Point | `ADBE Anchor Point` |
| Position | `ADBE Position` |
| X Position | `ADBE Position_0` |
| Y Position | `ADBE Position_1` |
| Z Position | `ADBE Position_2` |
| Scale | `ADBE Scale` |
| Orientation | `ADBE Orientation` |
| X Rotation | `ADBE Rotate X` |
| Y Rotation | `ADBE Rotate Y` |
| Rotation | `ADBE Rotate Z` |
| Opacity | `ADBE Opacity` |

### Text Properties
| Display Name | Match Name |
|---|---|
| Source Text | `ADBE Text Document` |
| Path Options | `ADBE Text Path Options` |
| More Options | `ADBE Text More Options` |
| Animators | `ADBE Text Animators` |

### Shape Layer (Contents group match names — partial list)
| Display Name | Match Name |
|---|---|
| Group | `ADBE Vector Group` |
| Rectangle | `ADBE Vector Shape - Rect` |
| Ellipse | `ADBE Vector Shape - Ellipse` |
| Star | `ADBE Vector Shape - Star` |
| Path | `ADBE Vector Shape - Group` |
| Fill | `ADBE Vector Graphic - Fill` |
| Stroke | `ADBE Vector Graphic - Stroke` |
| Gradient Fill | `ADBE Vector Graphic - G-Fill` |
| Gradient Stroke | `ADBE Vector Graphic - G-Stroke` |
| Merge Paths | `ADBE Vector Filter - Merge` |
| Offset Paths | `ADBE Vector Filter - Offset` |
| Trim Paths | `ADBE Vector Filter - Trim` |
| Repeater | `ADBE Vector Filter - Repeater` |
| Twist | `ADBE Vector Distort - Twist` |
| Pucker & Bloat | `ADBE Vector Distort - PuckerBloat` |
| Wiggle Paths | `ADBE Vector Distort - Roughen` |
| Zig Zag | `ADBE Vector Distort - ZigZag` |
| Rounded Corners | `ADBE Vector Filter - RC` |

</common_match_names>

---

<code_patterns>

## Common Code Patterns

### 1. Safe Script Template
```javascript
// Standard template with undo group and error handling
(function() {
    app.beginUndoGroup("Script Name");
    try {
        var comp = app.project.activeItem;
        if (!comp || !(comp instanceof CompItem)) {
            alert("Please select a composition.");
            return;
        }
        // === Your code here ===

    } catch(e) {
        alert("Error: " + e.toString() + "\nLine: " + e.line);
    } finally {
        app.endUndoGroup();
    }
})();
```

### 2. Get/Set a Transform Property
```javascript
var layer = comp.layer(1);
var pos = layer.property("Transform").property("Position");

// Get current value
var currentPos = pos.value;  // [x, y] or [x, y, z]

// Set static value
pos.setValue([960, 540]);

// Animate with keyframes
pos.setValueAtTime(0, [0, 540]);
pos.setValueAtTime(comp.duration, [1920, 540]);
```

### 3. Apply an Expression
```javascript
var layer = comp.layer(1);
var opacity = layer.property("Transform").property("Opacity");
opacity.expression = "Math.sin(time * 2) * 50 + 50";
```

### 4. Loop Through All Layers and Find Text Layers
```javascript
var comp = app.project.activeItem;
for (var i = 1; i <= comp.numLayers; i++) {
    var layer = comp.layer(i);
    if (layer instanceof TextLayer) {
        var sourceText = layer.property("Source Text");
        var doc = sourceText.value;
        writeLn("Text layer: " + doc.text);
    }
}
```

### 5. Add an Effect and Set Its Values
```javascript
var layer = comp.layer(1);
var effects = layer.property("Effects");
var blur = effects.addProperty("ADBE Gaussian Blur 2");
blur.property("Blurriness").setValue(25);
```

### 6. Create a Solid and Parent a Layer to It
```javascript
var comp = app.project.activeItem;
var ctrl = comp.layers.addNull(comp.duration);
ctrl.name = "Controller";

var target = comp.layer(2);
target.parent = ctrl;
```

### 7. Keyframe with Easy Ease
```javascript
var prop = comp.layer(1).property("Transform").property("Opacity");
prop.setValueAtTime(0, 0);
prop.setValueAtTime(1, 100);

var easeIn = new KeyframeEase(0, 33.33);
var easeOut = new KeyframeEase(0, 33.33);
prop.setTemporalEaseAtKey(1, [easeIn], [easeOut]);
prop.setTemporalEaseAtKey(2, [easeIn], [easeOut]);
prop.setInterpolationTypeAtKey(1, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
prop.setInterpolationTypeAtKey(2, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
```

### 8. Rename All Layers by Source Name
```javascript
var comp = app.project.activeItem;
app.beginUndoGroup("Rename Layers");
for (var i = 1; i <= comp.numLayers; i++) {
    var layer = comp.layer(i);
    if (layer instanceof AVLayer && layer.source) {
        layer.name = layer.source.name;
    }
}
app.endUndoGroup();
```

### 9. Add to Render Queue and Render
```javascript
var comp = app.project.activeItem;
var rqItem = app.project.renderQueue.items.add(comp);
rqItem.outputModules[1].file = new File("/output/render.mov");
app.project.renderQueue.render();
```

### 10. Find an Item by Name
```javascript
function getItemByName(name) {
    for (var i = 1; i <= app.project.numItems; i++) {
        if (app.project.item(i).name === name) {
            return app.project.item(i);
        }
    }
    return null;
}
var myComp = getItemByName("Main Comp");
```

### 11. Work with Markers
```javascript
var comp = app.project.activeItem;
var mv = new MarkerValue("Section Start");
mv.duration = 3.0;
mv.comment = "Begin intro sequence";
comp.markerProperty.setValueAtTime(0, mv);
```

### 12. Set Layer Blending Mode
```javascript
var layer = comp.layer(1);
layer.blendingMode = BlendingMode.MULTIPLY;
```

### 13. Time Conversion
```javascript
var comp = app.project.activeItem;
var fps = comp.frameRate;

// Frame number to seconds
var frameNum = 24;
var timeInSeconds = frameNum / fps;

// Seconds to timecode string
var tcString = timeToCurrentFormat(timeInSeconds, fps);

// Timecode string to seconds
var backToSeconds = currentFormatToTime(tcString, fps);
```

### 14. Apply Track Matte (AE 23.0+)
```javascript
var matteLayer = comp.layer(1);
var targetLayer = comp.layer(2);
targetLayer.setTrackMatte(matteLayer, TrackMatteType.ALPHA);
```

</code_patterns>

---

<gotchas_and_best_practices>

## Gotchas and Best Practices

### Indexing
- All AE **collections are 1-based** (`comp.layer(1)` is the first/topmost layer).
- `comp.selectedLayers` and `comp.selectedProperties` are **0-based arrays**.
- `item.usedIn` is a **0-based array**.
- `rqItem.outputModules` is **1-based**.

### Layer Order
- `layer.index = 1` is the **topmost** layer in the Timeline (renders on top).
- Higher index = further down in the stack = renders behind.

### Property Access
- Always use `layer.property("Transform").property("Position")` rather than `layer.transform.position` — the shorthand may not always work reliably.
- Use **match names** (`"ADBE Position"`) rather than display names for language-independent scripts.

### Undo Groups
- **Always** wrap scripts in `app.beginUndoGroup()` / `app.endUndoGroup()`.
- Use a `try/finally` block to guarantee `endUndoGroup()` is always called even on errors.

### isValid()
- After calling `prop.moveTo()` or other reordering operations, existing references may be **invalidated**. Use `isValid(obj)` to check before using stored references.

### instanceof Caveats
- `instanceof Layer` always returns `false` (base class).
- `instanceof AVItem` throws an error.
- Always use the most specific class: `instanceof CompItem`, `instanceof TextLayer`, etc.

### Math.random() vs generateRandomNumber()
- Always use `generateRandomNumber()` when setting property values in AE. `Math.random()` had a concurrency bug in AE CC 2015 (13.5.x).

### ExtendScript vs Modern JavaScript
- No arrow functions: use `function(x) { return x; }` not `(x) => x`.
- No `let`/`const`: use `var`.
- No template literals: use `"Hello " + name`.
- No `Array.prototype.forEach/map/filter`: use `for` loops.
- No `JSON.parse`/`JSON.stringify` by default (ExtendScript has limited JSON support — include a polyfill or use `eval()` carefully).
- No Promises, async/await, or setTimeout.

### Expressions vs Scripts
- **Scripts** (`.jsx`): run once, automate project changes, access the AE object model.
- **Expressions**: live in properties, evaluated every frame at render time, sandboxed — cannot access the file system or modify other properties.

### Performance
- Minimize `app.project.save()` calls during batch operations.
- Use `app.beginSuppressDialogs()` / `app.endSuppressDialogs()` when running automated operations.
- When replacing many footage items, call `replaceSource(..., false)` (no expression fixing) and run `app.project.autoFixExpressions()` once at the end.

### File Paths
- Use the ExtendScript `File` object with forward slashes: `new File("/Users/name/Desktop/file.mov")`.
- On Windows, use either forward slashes or escaped backslashes.
- `File.fsName` gives the native OS path string.

### Text Layer Source Text
- Setting text: `textLayer.property("Source Text").setValue("Hello")` auto-creates a TextDocument. Alternatively: `textLayer.property("Source Text").setValue(new TextDocument("Hello"))`.
- Modifying style: get the TextDocument via `.value`, modify its attributes, then call `.setValue(td)` to apply changes.

### Effects by Match Name
- Always use match names (e.g., `"ADBE Gaussian Blur 2"`) to add effects — display names are locale-dependent.
- Match names are stable across AE versions.

### Checking if activeItem is a CompItem
```javascript
var comp = app.project.activeItem;
if (!comp || !(comp instanceof CompItem)) {
    alert("Please open and select a composition first.");
    return;
}
```

</gotchas_and_best_practices>

</ae_scripting_context>
