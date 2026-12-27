// ----------------------------------------------------------------------------
// AstroHog Mosaic Pipeline
// Copyright (c) 2026 Jose Maria Barbeito
// Version 0.9.17
// ----------------------------------------------------------------------------

#engine v8
// Single-file distribution: all AstroHog helpers are embedded below.
// Only standard libraries supplied with PixInsight are included.
// Uses only the non-UI ImageSolver engine plus the astrometry/reprojection
// libraries shipped with PixInsight 1.9.4. Do not include ImageSolver.js here:
// its UI dependencies collide with AstroHog UI identifiers in the V8 runtime.
#define SETTINGS_MODULE "AstroHogMosaic"
#define SOLVER_SETTINGS_MODULE "ImageSolver"
#define VERSION "6.4.2"
#include <pjsr/astrometry/AstrometricMetadata.js>
#include <pjsr/astrometry/AstronomicalCatalogs.js>
#include <../src/scripts/ImageSolver/ImageSolverEngine.js>
#undef VERSION
#include <pjsr/astrometry/ImageReprojection.js>
#undef SETTINGS_MODULE
#define SETTINGS_MODULE "AstroHogMosaic"
#include <../src/scripts/MosaicByCoordinates/MosaicByCoordinatesEngine.js>
// End installed PixInsight library references.

#feature-id    AstroHog > Mosaic Pipeline
#feature-info  AstroHog 0.9.17 Public Beta 18 — mono and Bayer mosaic pipeline.

#include <pjsr/ButtonCodes.jsh>
#include <pjsr/FrameStyle.jsh>
#include <pjsr/DataType.jsh>
// PixInsight 1.9.4/V8 provides HorizontalSizer and VerticalSizer natively.
// Do not include legacy pjsr/Sizer.jsh: it redeclares these identifiers.
#include <pjsr/StdButton.jsh>
#include <pjsr/StdDialogCode.jsh>
#include <pjsr/StdIcon.jsh>
#include <pjsr/TextAlign.jsh>
#include <pjsr/UndoFlag.jsh>

(function () {
   "use strict";

   const SCRIPT_NAME = "AstroHog Mosaic Pipeline";
   const SCRIPT_VERSION = "0.9.17";
   const SCRIPT_RELEASE = "Public Beta 18";
   // Increment only when an output-affecting processing change requires all
   // deterministic products to be rebuilt. Compatibility-only script fixes
   // can then resume an existing revision safely.
   const PROCESSING_COMPATIBILITY_VERSION = "0.6.4";
   const PROJECT_SCHEMA_VERSION = 4;
   // Independent of panel processing: force rebuilding final mosaics when
   // their scientific recipe changes, while preserving solved/projection caches.
   const FINAL_MOSAIC_RECIPE_VERSION = "FIELD_VALIDATED_JOINT_IVAR_B68_V1";
   function finalRecipeForFilter(filter) {return FINAL_MOSAIC_RECIPE_VERSION;}
   let boundaryEvidenceCache=null;
   const FINAL_MOSAIC_FEATHER_PIXELS = 32;
   const POINTING_TOLERANCE_ARCMIN = 3;
   // For explicitly numbered OBJECT panels, admit drift up to half the shorter
   // field dimension from the cluster anchor. Keep unrelated names and unknown
   // fields on the original conservative coordinate rule.
   const NAMED_PANEL_DRIFT_FRACTION = 0.5;
   function numberedPanelName(frame) {
      const name=String(frame.object||"").trim().toLowerCase();
      return /[_ -]\d+[-_]\d+$/.test(name)?name:"";
   }
   const groupingFieldCache={};
   function groupingShortFieldArcmin(frame) {
      const key=frame.path;
      let scale=Number(frame.groupingScaleArcsec)||0;
      if(!(scale>0)&&Object.prototype.hasOwnProperty.call(groupingFieldCache,key))return groupingFieldCache[key];
      if(!(scale>0))try{scale=headerImageScaleArcsec(frame.path);}catch(e){}
      const field=Math.min(Number(frame.width),Number(frame.height))*scale/60;
      return groupingFieldCache[key]=isFinite(field)&&field>0?field:0;
   }
   const SUPPORTED_EXTENSIONS = [".fits", ".fit", ".fts", ".xisf"];
   const FRAME_TAB_TYPES = ["LIGHT", "DARK", "FLAT", "BIAS", "OTHER"];
   const FRAME_TAB_LABELS = ["Lights", "Darks", "Flats", "Biases", "Needs review"];
   let activeRunLogPath = "";
   let runLogCaptureActive = false;

   function processEnum(type,name) {
      // V8 exposes process enums on the constructor. Legacy runtimes placed
      // them on the prototype. Never coerce a missing enum to zero: zero can
      // silently select a different sample format, color space or error policy.
      const candidates=[type[name],type.prototype?type.prototype[name]:undefined];
      for(let i=0;i<candidates.length;++i){
         const value=candidates[i];
         if(typeof value==="number" && isFinite(value) && Math.floor(value)===value && value>=-2147483648 && value<=2147483647)return value;
         if(typeof value==="bigint" && value>=-2147483648n && value<=2147483647n)return Number(value);
      }
      throw new Error("Missing integer process enum "+(type.name||"process")+"."+name+". No default was substituted.");
   }

   function canonicalPath(path) {
      if (path === null || path === undefined)
         return "";
      const raw = String(path).trim();
      if (raw.length === 0)
         return "";
      return File.fullPath(raw).replace(/\\/g, "/");
   }

   function parentDirectory(path) {
      // File.extractDirectory can omit a Windows drive. Keep the volume/UNC
      // root in the canonical absolute path instead of resolving it on C:.
      let normalized=canonicalPath(path);
      if(!normalized)return "";
      while(normalized.length>1 && normalized.endsWith("/") && !/^[A-Za-z]:\/$/.test(normalized))
         normalized=normalized.slice(0,-1);
      if(normalized==="/" || /^[A-Za-z]:\/$/.test(normalized) || /^\/\/[^/]+\/[^/]+$/.test(normalized))
         return normalized;
      const slash=normalized.lastIndexOf("/");
      if(slash===0)return "/";
      if(slash===2 && normalized.charAt(1)===":")return normalized.slice(0,3);
      return slash>0 ? normalized.slice(0,slash) : "";
   }

   function isAsciiLetter(character) {
      if (!character || character.length !== 1)
         return false;
      const code = character.charCodeAt(0);
      return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
   }

   function isAbsoluteFilesystemPath(path) {
      const value = String(path || "").split("\\").join("/");
      const driveAbsolute = value.length >= 3 && isAsciiLetter(value.charAt(0)) &&
         value.charAt(1) === ":" && value.charAt(2) === "/";
      const uncAbsolute = value.length >= 2 && value.charAt(0) === "/" && value.charAt(1) === "/";
      const unixAbsolute = value.length >= 1 && value.charAt(0) === "/";
      return driveAbsolute || uncAbsolute || unixAbsolute;
   }

   function filesystemDrive(path) {
      const value = String(path || "").split("\\").join("/");
      if (value.length >= 3 && isAsciiLetter(value.charAt(0)) &&
          value.charAt(1) === ":" && value.charAt(2) === "/")
         return (value.charAt(0) + ":").toUpperCase();
      return "";
   }

   function requireAbsoluteFilesystemPath(path, label) {
      const value = canonicalPath(path);
      if (value.length === 0 || !isAbsoluteFilesystemPath(value))
         throw new Error((label || "Path") + " must be an absolute filesystem path: " + String(path || ""));
      return value;
   }

   function assertProjectOutputPath(projectDirectory, path) {
      const root = requireAbsoluteFilesystemPath(projectDirectory, "AstroHog project folder").replace(/\/+$/, "");
      const candidate = requireAbsoluteFilesystemPath(path, "AstroHog output path");
      const rootDrive = filesystemDrive(root);
      const candidateDrive = filesystemDrive(candidate);
      if (rootDrive.length > 0 && candidateDrive.length > 0 && rootDrive !== candidateDrive)
         throw new Error("Refusing cross-drive AstroHog output: " + candidate + " (project drive: " + rootDrive + ")");
      const rootLower = root.toLowerCase();
      const candidateLower = candidate.toLowerCase();
      if (candidateLower !== rootLower && candidateLower.indexOf(rootLower + "/") !== 0)
         throw new Error("Refusing to write outside the selected AstroHog project folder: " + candidate +
            " (project: " + root + ")");
      return candidate;
   }

   function projectOutputPath(projectDirectory, relativePath) {
      const root = canonicalPath(projectDirectory).replace(/\/+$/, "");
      const relative = String(relativePath || "").replace(/^\/+/, "");
      return assertProjectOutputPath(root, root + "/" + relative);
   }

   function parentDirectoryOf(path) {
      return parentDirectory(path);
   }

   function directoryDialogPath(path) {
      const normalized = canonicalPath(path);
      return normalized.charAt(normalized.length - 1) === "/" ? normalized : normalized + "/";
   }

   function extensionOf(path) {
      return File.extractExtension(path).toLowerCase();
   }

   function isSupportedImage(path) {
      return SUPPORTED_EXTENSIONS.indexOf(extensionOf(path)) >= 0;
   }

   function keywordMap(keywords) {
      let map = {};
      for (let i = 0; i < keywords.length; ++i) {
         const key = String(keywords[i].name || "").trim().toUpperCase();
         if (key.length > 0 && map[key] === undefined)
            map[key] = String(keywords[i].strippedValue || keywords[i].value || "").trim();
      }
      return map;
   }

   function firstKeyword(map, names, fallback) {
      for (let i = 0; i < names.length; ++i) {
         if (map[names[i]] !== undefined && String(map[names[i]]).trim().length > 0)
            return String(map[names[i]]).trim();
      }
      return fallback;
   }

   function numberKeyword(map, names) {
      const raw = firstKeyword(map, names, "");
      if (raw.length === 0)
         return null;
      const value = Number(raw.replace(/^['\"]|['\"]$/g, ""));
      return isFinite(value) ? value : null;
   }

   function coordinateKeyword(map, names) {
      for (let i = 0; i < names.length; ++i)
         if (map[names[i]] !== undefined && String(map[names[i]]).trim().length > 0)
            return { name: names[i], value: cleanedToken(map[names[i]]) };
      return null;
   }

   function sexagesimalValue(value) {
      const parts = String(value).trim().replace(/[hHdDmMsS]/g, ":").split(/[:\s]+/);
      if (parts.length < 2)
         return null;
      const first = Number(parts[0]);
      const second = Number(parts[1]);
      const third = parts.length > 2 ? Number(parts[2]) : 0;
      if (!isFinite(first) || !isFinite(second) || !isFinite(third))
         return null;
      const sign = first < 0 || String(parts[0]).charAt(0) === "-" ? -1 : 1;
      return sign * (Math.abs(first) + Math.abs(second) / 60 + Math.abs(third) / 3600);
   }

   function rightAscensionDegrees(keyword) {
      if (keyword === null)
         return null;
      const raw = keyword.value;
      if (/[:\s]/.test(raw)) {
         const hours = sexagesimalValue(raw);
         return hours === null ? null : ((hours * 15) % 360 + 360) % 360;
      }
      const value = Number(raw);
      if (!isFinite(value))
         return null;
      if (keyword.name === "CRVAL1" || Math.abs(value) > 24)
         return ((value % 360) + 360) % 360;
      return ((value * 15) % 360 + 360) % 360;
   }

   function declinationDegrees(keyword) {
      if (keyword === null)
         return null;
      if (/[:\s]/.test(keyword.value))
         return sexagesimalValue(keyword.value);
      const value = Number(keyword.value);
      return isFinite(value) ? value : null;
   }

   function cleanedToken(value) {
      return String(value || "")
         .replace(/^['\"]|['\"]$/g, "")
         .trim();
   }

   function normalizeFrameType(value) {
      const token = cleanedToken(value).toUpperCase().replace(/[ _-]+/g, "");
      if (token.indexOf("LIGHT") >= 0 || token === "OBJECT" || token === "SCIENCE") return "LIGHT";
      if (token.indexOf("DARKFLAT") >= 0 || token.indexOf("FLATDARK") >= 0) return "DARK_FLAT";
      if (token.indexOf("DARK") >= 0) return "DARK";
      if (token.indexOf("FLAT") >= 0) return "FLAT";
      if (token.indexOf("BIAS") >= 0 || token.indexOf("OFFSET") >= 0) return "BIAS";
      return "UNKNOWN";
   }

   function normalizeFilter(value) {
      const original = cleanedToken(value);
      const token = original.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (token === "S" || token === "S2" || token === "SII" || token.indexOf("SULFUR") >= 0 || token.indexOf("SULPHUR") >= 0)
         return "SII";
      if (token === "H" || token === "HA" || token === "HALPHA" || token.indexOf("HYDROGENALPHA") >= 0)
         return "HA";
      if (token === "O" || token === "O3" || token === "OIII" || token.indexOf("OXYGEN") >= 0)
         return "OIII";
      if (token === "L" || token === "LUM" || token === "LUMINANCE") return "L";
      if (token === "R" || token === "RED") return "R";
      if (token === "G" || token === "GREEN") return "G";
      if (token === "B" || token === "BLUE") return "B";
      return original.length > 0 ? original : "UNKNOWN";
   }

   function safeKey(value) {
      const token = cleanedToken(value).toUpperCase().replace(/[^A-Z0-9.+-]/g, "_");
      return token.length > 0 ? token : "UNKNOWN";
   }

   function exposureKey(value) {
      return value === null ? "UNKNOWN" : String(Math.round(value * 1000) / 1000);
   }

   const RUN_FILTERS=["R","G","B","SII","HA","OIII"];
   function filterTokens(text,header){
      // Reject ambiguous combinations. A slot number is not a filter identity.
      const v=cleanedToken(text).toUpperCase().replace(/Α/g,"ALPHA")
         .replace(/(?:HYDROGEN|H)[ _.-]*ALPHA/g,"HA")
         .replace(/(?:OXYGEN|O)[ _.-]*III/g,"OIII")
         .replace(/(?:SULFUR|SULPHUR|S)[ _.-]*II/g,"SII");
      const tags=v.split(/[^A-Z0-9]+/).filter(Boolean),found=new Set();
      for(let t of tags){
         t=t.replace(/^(?:FILTER|FILT)(?=[A-Z])/,"");
         t=t.replace(/^(HA|OIII|SII|O3|S2)\d+NM$/,"$1");
         if(!header&&["S","H","O"].includes(t))continue;
         if(!/^(R|G|B|RED|GREEN|BLUE|SII|S2|S|HA|H|OIII|O3|O|L|LUM|LUMINANCE)$/.test(t))continue;
         found.add(normalizeFilter(t));
      }
      return Array.from(found);
   }
   function detectFilter(map,path){
      const keys=["FILTER","FILTNAME","FILTERID","FILTER1","FILTER2","FILTNAME1","FILT-NAM","FILTER-N","FILTERNAME","FILT","INSFLNAM"];
      let raw="",origin="";
      for(const k of keys){
         const value=cleanedToken(map[k]);
         if(!value)continue;
         if(!raw){raw=value;origin=k;}
         const matches=filterTokens(value,true);
         if(matches.length>1)return {name:"UNKNOWN",source:"Ambiguous "+k,raw:value};
         if(matches.length===1)return {name:matches[0],source:k,raw:value};
         if(/^(?:RGB|LRGB|OSC|DUAL|TRI|HOO|SHO)/i.test(value))break;
      }
      if(/^(?:RGB|LRGB|OSC|DUAL|TRI|HOO|SHO)/i.test(raw))return {name:raw,source:origin,raw:raw};
      const file=filterTokens(fileBaseName(path),false);
      const dirs=canonicalPath(path).split("/").slice(0,-1).reverse();
      let folder="";
      for(const part of dirs){
         const label=part.replace(/^(?:filter|lights?|flats?)[ _=-]+/i,"");
         if(!/^(?:r|g|b|red|green|blue|ha|h[ _-]?alpha|hα|oiii|o3|sii|s2|l|lum|luminance)(?:[ _-]*\d+(?:\.\d+)?nm)?$/i.test(label))continue;
         folder=filterTokens(label,false)[0]||"";break;
      }
      if(file.length>1||folder&&file.length&&folder!==file[0])return {name:"UNKNOWN",source:"Conflicting path labels",raw:raw};
      if(file.length||folder)return {name:file[0]||folder,source:file.length?"Filename":"Folder",raw:raw};
      return {name:raw||"UNKNOWN",source:origin||"Unknown",raw:raw};
   }
   function assignFilter(frame,override){
      if(!frame||!["LIGHT","FLAT"].includes(frame.frameType))return;
      if(override&&!RUN_FILTERS.includes(override)&&!/^[a-z0-9][a-z0-9_. +()-]{0,47}$/i.test(override))throw Error("Invalid filter assignment: "+override);
      if(override)frame.filterOverride=override;else delete frame.filterOverride;
      frame.filter=override||frame.detectedFilter||"UNKNOWN";
      frame.filterSource=override?"Manual":frame.detectedFilterSource;
      frame.warnings=frame.warnings.filter(w=>w!=="Missing filter"&&!w.startsWith("Filter: ")&&!w.startsWith("Master flat needs FILTER"));
      if(frame.bayerPattern)frame.warnings.push("Filter: Bayer "+frame.bayerPattern+" → RGB");
      else if(!RUN_FILTERS.includes(frame.filter)&&frame.frameType==="LIGHT")frame.warnings.push("Filter: edit the group to assign a supported filter");
      else if(override||["Folder","Filename"].includes(frame.filterSource)||frame.originalFilter&&frame.originalFilter.toUpperCase()!==frame.filter)
         frame.warnings.push("Filter: "+frame.filter+" ("+frame.filterSource+(frame.originalFilter?", header: "+frame.originalFilter:"")+")");
      frame.calibrationGroup=[frame.frameType,safeKey(frame.filter),"EXP"+exposureKey(frame.exposureSeconds)].join("|");
      if(frame.frameType==="LIGHT")frame.integrationGroup=frame.calibrationGroup;
   }
   function activeTab(ui){
      const t=ui.frames_TabBox,i="currentPageIndex" in t?t.currentPageIndex:t.currentPage;
      return typeof i==="number"?ui.visiblePageKeys[i]:ui.visiblePageKeys.find(k=>ui.pageForKey(k)===i);
   }
   // A LIGHT header in a calibration directory needs an explicit decision.
   // Do not reclassify it as a flat or silently use it as science data.
   function suspectLight(f){
      if(!f||f.frameType!=="LIGHT"||f.frameTypeSource==="USER")return false;
      const parts=parentDirectory(f.path).split("/").reverse();
      for(const part of parts){
         if(/^(?:lights?|science)$/i.test(part))return false;
         if(/^(?:master[ _-]*)?(?:flats?|darks?|bias(?:es)?|flat[ _-]*darks?|dark[ _-]*flats?)$/i.test(part))return true;
      }
      return false;
   }
   // Only sibling channels generated by the same Bayer acquisition may share a light.
   function claimExposure(seen,job,path){
      const key=reportFrameKey(path), prior=seen.get(key);
      const family=job.cfaPattern && /^[RGB]$/.test(job.filter) && job.jobId.indexOf(job.filter+"_OSC_")===0
         ? JSON.stringify([job.jobId.slice(1),job.cfaPattern,job.acquisitionFilter,job.exposureSeconds]) : null;
      if(prior){
         if(!family || family!==prior.family || prior.channels.has(job.filter))
            throw Error("Duplicate exposure in "+prior.id+" and "+job.jobId+": "+path);
         prior.channels.add(job.filter);
      }else seen.set(key,{id:job.jobId,family:family,channels:new Set([job.filter])});
   }

   function checkScienceSources(manifest,jobs){
      const claims=new Map();
      jobs.forEach(j=>j.lightPaths.forEach(p=>claimExposure(claims,j,p)));
      const included=new Set();
      jobs.forEach(j=>j.lightPaths.forEach(p=>included.add(reportFrameKey(p))));
      const review=manifest.frames.filter(f=>included.has(reportFrameKey(f.path))&&suspectLight(f));
      if(review.length)throw Error(review.length+" lights in calibration folders. First folder: "+parentDirectory(review[0].path)+
         ". On Needs review, remove the unrelated groups from the list, or explicitly set their frame type. Then build and save the plan.");
   }
   function libraryTab(f){
      if(suspectLight(f))return "OTHER";
      if(f&&f.frameType==="DARK_FLAT")return "DARK";
      return f&&FRAME_TAB_TYPES.includes(f.frameType)?f.frameType:"OTHER";
   }
   function copyLibraryOptions(frame,old){
      if(!old)return frame;
      if(old.filterOverride)assignFilter(frame,old.filterOverride);
      if(frame.bayerPattern&&old.patternOverride){
         frame.headerPattern=frame.bayerPattern;frame.bayerPattern=frame.patternOverride=old.patternOverride;
      }
      if(old.libraryExcluded)frame.libraryExcluded=true;
      if(old.sessionOverride!==undefined)frame.sessionOverride=old.sessionOverride;
      if(frame.frameType==="LIGHT"&&old.calibrationOverride)frame.calibrationOverride=Object.assign({},old.calibrationOverride);
      return frame;
   }
   function rescanFrame(path,role,old){return copyLibraryOptions(metadataFromFile(path,role),old);}
   function editDialog(title,note){
      const dlg=new Dialog;
      dlg.windowTitle=title;dlg.sizer=new VerticalSizer;dlg.sizer.margin=12;dlg.sizer.spacing=7;
      const info=new Label(dlg);info.text=note;info.wordWrapping=true;info.minWidth=400;dlg.sizer.add(info);
      return dlg;
   }
   function editField(dlg,title,items,initial){
      const row=new HorizontalSizer;row.spacing=8;
      const label=new Label(dlg);label.text=title;label.minWidth=112;row.add(label);
      const field=items?new ComboBox(dlg):new Edit(dlg);
      if(items){items.forEach(v=>field.addItem(v));field.currentItem=initial||0;}else field.text=initial||"";
      field.minWidth=270;row.add(field,100);dlg.sizer.add(row);return field;
   }
   function confirmEdit(dlg){
      const row=new HorizontalSizer;row.addStretch();
      const cancel=new PushButton(dlg);cancel.text="Cancel";cancel.onClick=()=>dlg.done(StdDialogCode_Cancel);row.add(cancel);
      const apply=new PushButton(dlg);apply.text="Apply";apply.onClick=()=>dlg.done(StdDialogCode_Ok);row.add(apply);
      dlg.sizer.add(row);dlg.adjustToContents();return dlg.execute()===StdDialogCode_Ok;
   }
   function editSafely(action){
      try{action();}catch(e){new MessageBox(String(e),SCRIPT_NAME,StdIcon_Warning,StdButton_Ok).execute();}
   }
   function editLibrary(ui,type,node){
      let paths=Object.keys(ui.selectedFramePaths(type));
      if(node&&(!node.selected||!paths.length)){
         paths=[];
         if(node.sourceIdentity)paths.push(node.sourceIdentity.toLowerCase());
         else for(let i=0;i<node.numberOfChildren;++i)paths.push(node.child(i).sourceIdentity.toLowerCase());
      }
      const frames=paths.map(k=>ui.frameCache[k]).filter(Boolean);
      if(!frames.length)throw Error("Select a file or group first.");
      const dlg=editDialog("Edit selected frames",frames.length+" file(s). Changes apply to this project only. Build and save to keep them.");
      const roles=["","AUTO","LIGHT","DARK","FLAT","BIAS"];
      const role=editField(dlg,"Frame type",["Keep current","Automatic","Light","Dark","Flat","Bias"]);
      const master=editField(dlg,"Calibration",["Keep current","Raw","Master"]);
      const filters=Array.from(new Set(RUN_FILTERS.concat(Object.values(ui.frameCache).map(f=>f.filter).filter(f=>f&&f!=="UNKNOWN"))));
      const filter=editField(dlg,"Filter",["Keep current","Automatic"].concat(filters));
      const patterns=["RGGB","BGGR","GRBG","GBRG"];
      const bayer=frames.every(f=>f.bayerPattern)?editField(dlg,"Bayer pattern",["Keep current","From header"].concat(patterns)):null;
      const session=editField(dlg,"Session",["Keep current","From folder","Shared / no session","Set name below"]);
      const name=editField(dlg,"Session name",null);name.enabled=false;
      session.onItemSelected=i=>{name.enabled=i===3;};
      const incl=editField(dlg,"Processing",["Keep current","Include","Exclude"]);
      if(!confirmEdit(dlg))return;
      if(session.currentItem===3&&!name.text.trim())throw Error("Enter a session name.");
      const changed=frames.map(function(f){
         let assignment=importAssignment(f);
         const choice=roles[role.currentItem];
         if(choice==="AUTO")assignment=null;
         let next=choice==="AUTO"?metadataFromFile(f.path,null):f;
         if(master.currentItem||choice&&choice!=="AUTO"){
            const kind=choice&&choice!=="AUTO"?choice:next.frameType;
            if(kind==="UNKNOWN"||kind==="LIGHT"&&master.currentItem===2)throw Error("Choose a calibration frame type for a master.");
            const isMaster=kind!=="LIGHT"&&(master.currentItem?master.currentItem===2:next.isMaster);
            assignment=(isMaster?"USERMASTER_":"RAW_")+kind;
         }
         next=rescanFrame(f.path,assignment,f);
         if(filter.currentItem)assignFilter(next,filters[filter.currentItem-2]);
         if(session.currentItem===1)delete next.sessionOverride;
         if(session.currentItem===2)next.sessionOverride="";
         if(session.currentItem===3)next.sessionOverride=name.text.trim();
         if(bayer&&bayer.currentItem&&next.bayerPattern){
            if(bayer.currentItem===1){next.bayerPattern=next.headerPattern||next.bayerPattern;delete next.patternOverride;}
            else next.bayerPattern=next.patternOverride=patterns[bayer.currentItem-2];
         }
         if(incl.currentItem)next.libraryExcluded=incl.currentItem===2;
         if(next.filter!==f.filter||sessionOf(next)!==sessionOf(f))delete next.calibrationOverride;
         if(next.bayerPattern)assignFilter(next,next.filterOverride);
         return next;
      });
      ui.invalidatePlan();
      changed.forEach(f=>{
         const key=f.path.toLowerCase();
         ui.frameCache[key]=f;
         if(importAssignment(f))ui.forcedTypes[key]=importAssignment(f);else delete ui.forcedTypes[key];
      });
      ui.refreshFrameTabs();
   }
   function libraryActions(page,tree,text,action){
      const bar=new HorizontalSizer;bar.addStretch();
      const edit=new PushButton(page);edit.text=text;
      edit.onClick=()=>editSafely(()=>action(tree.currentNode));bar.add(edit);page.sizer.add(bar);
      tree.onNodeActivated=function(node,column){editSafely(()=>action(node,column));};
      tree.onMouseRelease=function(x,y,button){
         if(button!==(typeof MouseButton_Right==="number"?MouseButton_Right:2))return;
         editSafely(()=>action(typeof tree.nodeAt==="function"?tree.nodeAt(x,y):tree.currentNode));
      };
   }

   function calibrationRows(frames){
      const groups=new Map();
      frames.forEach(f=>{
         if(f.libraryExcluded||f.frameType!=="LIGHT")return;
         const key=frameGroupLabel(f);
         if(!groups.has(key))groups.set(key,[]);
         groups.get(key).push(f);
      });
      const rows=[];
      groups.forEach(lights=>sessionGroups(lights).forEach(batch=>{
         const pool=frames.filter(f=>!f.libraryExcluded&&f.frameType!=="LIGHT");
         const inputs=matchingCalibrationInputs(batch[0],pool,batch);
         const plan=buildCalibrationPlan(pool.concat(batch))[0];
         rows.push({lights:batch,pool:pool,inputs:inputs,plan:plan,session:sessionLabel(sessionOf(batch[0]))});
      }));
      return rows;
   }
   function setCalibrationChoice(row,label,value){
      row.lights.forEach(f=>{
         const choices=Object.assign({},f.calibrationOverride||{});
         if(value)choices[label]=value;else delete choices[label];
         if(Object.keys(choices).length)f.calibrationOverride=choices;else delete f.calibrationOverride;
      });
   }
   function editCalibration(ui,node,column){
      if(!node||!node.calRow)throw Error("Select a calibration row first.");
      const row=node.calRow,ref=row.lights[0],inputs=row.inputs;
      const dlg=editDialog("Calibration assignments",row.session+" • "+row.plan.lightGroup+" • "+row.lights.length+" lights. Only compatible masters are listed.");
      const fields=[];
      function add(label,title,kind,paths,accept){
         const options=["","NONE","RAW"],names=["Automatic","None","Raw frames only"];
         row.pool.filter(f=>f.isMaster&&kind.includes(f.frameType)&&accept(f)).forEach(f=>{
            options.push(f.path);
            const short=sessionLabel(sessionOf(f))+" / "+displayFileName(f.path);
            names.push(short.length>70?short.slice(0,66)+"…":short);
         });
         const current=(ref.calibrationOverride||{})[label]||"";
         if(!options.includes(current)){options.push(current);names.push("Unavailable — choose another assignment");}
         const field=editField(dlg,title,names,options.indexOf(current));
         const hint=new Label(dlg);hint.wordWrapping=true;hint.maxWidth=540;
         const describe=i=>{
            const selected=options[i];
            hint.text=selected&&i>2?selected:i===0?(paths.length===1?paths[0]:paths.length+" matching files"):"";
            field.toolTip=hint.text;
         };
         field.onItemSelected=describe;describe(field.currentItem);dlg.sizer.add(hint);
         fields.push({field:field,options:options,label:label});
      }
      const compatible=(f,temp)=>row.lights.every(l=>calibrationCompatible(f,l,temp));
      add("dark","Dark",["DARK"],inputs.darkPaths,f=>compatible(f,true)&&exposureMatches(f.exposureSeconds,ref.exposureSeconds));
      add("flat","Flat",["FLAT"],inputs.flatPaths,f=>compatible(f,false)&&f.filter===ref.filter);
      add("bias","Bias",["BIAS"],inputs.biasPaths,f=>compatible(f,false));
      const raw=row.pool.filter(f=>!f.isMaster&&inputs.flatPaths.includes(f.path));
      Array.from(new Set(raw.map(f=>f.exposureSeconds))).filter(t=>t!==null).forEach(t=>{
         const key=exposureKey(t)+"s";
         add("flat-dark "+key,"Flat dark "+key,["DARK","DARK_FLAT"],inputs.flatDarkPaths,
            f=>exposureMatches(f.exposureSeconds,t)&&raw.filter(r=>exposureMatches(r.exposureSeconds,t)).every(r=>calibrationCompatible(f,r,true)));
      });
      const focus=fields[[0,1,3,2][column-2]];
      if(focus&&typeof focus.field.focus==="function")focus.field.focus();
      if(!confirmEdit(dlg))return;
      ui.invalidatePlan();
      fields.forEach(item=>setCalibrationChoice(row,item.label,item.options[item.field.currentItem]));
      ui.refreshFrameTabs();
   }


   function importHints(path){
      const parts=canonicalPath(path).split("/").reverse();
      let type="UNKNOWN",master=false;
      for(let i=0;i<parts.length;i++){
         const part=parts[i].toUpperCase();
         const match=part.replace(/(?:^|[_ -])OFFSET[_ =-]+[0-9]+/g,"_").match(/(?:^|[^A-Z0-9])(?:(MASTER)[ _.-]*)?(DARK[ _.-]*FLATS?|FLAT[ _.-]*DARKS?|LIGHTS?|DARKS?|FLATS?|BIAS(?:ES)?|OFFSET)(?=$|[^A-Z])/);
         if(match&&type==="UNKNOWN")type=normalizeFrameType(match[2]);
         if((match&&match[1]&&type===normalizeFrameType(match[2]))||/^(?:MASTERS?|CALIBRATION[ _-]MASTERS?)$/.test(part)||(!i&&/(^|[_. -])MASTER([_. -]|$)/.test(part)))master=true;
         if(i>=2&&type!=="UNKNOWN")break;
      }
      return {type:type,master:master};
   }
   function importAssignment(frame){
      return frame.roleOverride||(frame.frameTypeSource==="USER"?(frame.isMaster?"MASTER_":"")+frame.frameType:null);
   }
   function classifyInput(result,map,path,assignment){
      const hint=importHints(path),label=firstKeyword(map,["IMAGETYP","IMAGETYPE","FRAME","FRAMETYP","TYPE"],"");
      const forced=assignment?assignment.replace(/^(?:RAW_|USERMASTER_|MASTER_)/,""):"";
      const explicit=!!assignment&&assignment.indexOf("MASTER_")===0;
      result.headerFrameType=["IMAGETYP","IMAGETYPE","FRAME","FRAMETYP","TYPE"].map(k=>normalizeFrameType(map[k]||"")).find(t=>t!=="UNKNOWN")||"UNKNOWN";
      const known=result.headerFrameType!=="UNKNOWN"?result.headerFrameType:hint.type;
      const master=assignment&&assignment.startsWith("RAW_")?false:
         explicit||!!(assignment&&assignment.startsWith("USERMASTER_"))||hint.master||/MASTER/i.test(label)||/MASTER/i.test(map.TYPE||"")||/^(T|TRUE|1)$/i.test(cleanedToken(map.MASTER||""));
      if(assignment&&/^(RAW_|USERMASTER_)/.test(assignment))result.roleOverride=assignment;
      if(explicit&&known!=="UNKNOWN"&&known!==forced&&!(known==="DARK_FLAT"&&forced==="DARK"))
         throw Error("Selected master type conflicts with "+known+": "+path);
      result.frameType=forced||known;
      if(!forced&&result.headerFrameType==="UNKNOWN")result.frameTypeSource="PATH";
      if(!forced&&result.frameType==="DARK"&&hint.type==="DARK_FLAT")result.frameType="DARK_FLAT";
      result.isMaster=master&&["BIAS","DARK","FLAT","DARK_FLAT"].includes(result.frameType);
      result.processedLight=master&&result.frameType==="LIGHT";
      if(result.processedLight)result.frameType="UNKNOWN";
   }

   function metadataFromFile(path, forcedFrameType, filterOverride) {
      const result = {
         path: canonicalPath(path),
         frameType: "UNKNOWN",
         headerFrameType: "UNKNOWN",
         frameTypeSource: forcedFrameType ? "USER" : "HEADER",
         filter: "UNKNOWN",
         exposureSeconds: null,
         temperatureC: null,
         gain: null,
         offset: null,
         width: null,
         height: null,
         binX: null,
         binY: null,
         camera: "UNKNOWN",
         object: "UNKNOWN",
         dateObs: "",
         rightAscensionDeg: null,
         declinationDeg: null,
         coordinateSource: "",
         calibrationGroup: "",
         integrationGroup: "",
         warnings: []
      };

      const format = new FileFormat(extensionOf(path), true, false);
      if (format.isNull)
         throw new Error("No installed reader for " + extensionOf(path));

      const instance = new FileFormatInstance(format);
      let descriptions;
      try {
         descriptions = instance.open(resolveInputPath(path), "verbosity 0");
         if (!descriptions || descriptions.length < 1)
            throw new Error("The file contains no readable images.");

         const map = keywordMap(instance.keywords || []);
         result.width=Number(descriptions[0].width);
         result.height=Number(descriptions[0].height);
         const groupingFocal=numberKeyword(map,["FOCALLEN","FOCAL","FOCLEN","FOCALLENGTH"]);
         const groupingPixel=numberKeyword(map,["XPIXSZ","PIXSIZE","PIXELSIZE","XPIXSIZE"]);
         result.groupingScaleArcsec=groupingFocal>0&&groupingPixel>0?206.264806247*groupingPixel/groupingFocal:0;
         result.gain=numberKeyword(map,["GAIN","EGAINSET"]);
         result.offset=numberKeyword(map,["OFFSET","BLKLEVEL"]);
         classifyInput(result,map,path,forcedFrameType);
         const pattern=cleanedToken(firstKeyword(map,["BAYERPAT"],"")).toUpperCase();
         if(result.frameType==="LIGHT" && /^(RGGB|BGGR|GRBG|GBRG)$/.test(pattern)){
            result.headerPattern=result.bayerPattern=pattern;
            result.bayerOffsets=["XBAYROFF","YBAYROFF"].map(k=>numberKeyword(map,[k])||0);
         }
         result.channels=Number(descriptions[0].numberOfChannels);
         if(result.isMaster&&(descriptions.length!==1||result.channels!==1))throw Error("Use a single monochrome calibration master.");
         if(result.frameType==="LIGHT"||result.frameType==="FLAT"){
            const d=detectFilter(map,path);
            result.originalFilter=d.raw;result.detectedFilter=d.name;result.detectedFilterSource=d.source;
            result.filter=d.name;
         }else result.filter=normalizeFilter(firstKeyword(map,["FILTER","FILTERID","FILTNAME"],""));
         result.exposureSeconds = numberKeyword(map, ["EXPTIME", "EXPOSURE"]);
         if(result.isMaster){
            const base=fileBaseName(path);
            if(result.frameType.indexOf("DARK")===0&&result.exposureSeconds===null){
               const e=base.match(/(?:^|[_ -])(?:EXPTIME|EXPOSURE|EXP)[-_ ]+(\d+(?:\.\d+)?)(?=$|[_ -])/i)||base.match(/(?:^|[_ -])(?:EXPTIME[-_ ]*)?(\d+(?:\.\d+)?)\s*S(?:EC)?(?:$|[_ -])/i);
               if(e)result.exposureSeconds=Number(e[1]);
               else result.warnings.push("Master dark needs EXPTIME or an exposure such as 300s in its filename");
            }
         }
         result.temperatureC = numberKeyword(map, ["CCD-TEMP", "CCD_TEMP", "SENSOR-T", "SET-TEMP"]);
         if(result.isMaster){
            const base=fileBaseName(path);
            [["gain","GAIN"],["offset","OFFSET"],["temperatureC","SETTEMP"]].forEach(function(pair){
               const m=base.match(new RegExp("(?:^|[_ ])"+pair[1]+"[_ ]+([+-]?[0-9]+(?:[.][0-9]+)?)(?=$|[_ ])","i"));
               if(result[pair[0]]===null&&m)result[pair[0]]=Number(m[1]);
            });
         }
         result.binX = numberKeyword(map, ["XBINNING", "BINX"]);
         result.binY = numberKeyword(map, ["YBINNING", "BINY"]);
         result.camera = cleanedToken(firstKeyword(map, ["INSTRUME", "CAMERA", "DETECTOR"], "UNKNOWN"));
         result.object = cleanedToken(firstKeyword(map, ["OBJECT", "OBJNAME"], "UNKNOWN"));
         result.dateObs = cleanedToken(firstKeyword(map, ["DATE-OBS", "DATEOBS"], ""));
         const raKeyword = coordinateKeyword(map, ["OBJCTRA", "RA", "CRVAL1"]);
         const decKeyword = coordinateKeyword(map, ["OBJCTDEC", "DEC", "CRVAL2"]);
         result.rightAscensionDeg = rightAscensionDegrees(raKeyword);
         result.declinationDeg = declinationDegrees(decKeyword);
         if (raKeyword !== null && decKeyword !== null)
            result.coordinateSource = raKeyword.name + "/" + decKeyword.name;
      } finally {
         if (instance.isOpen)
            instance.close();
      }

      if (forcedFrameType && result.headerFrameType !== "UNKNOWN" && result.headerFrameType !== result.frameType)
         result.warnings.push("Header says " + result.headerFrameType + "; using user assignment " + forcedFrameType);
      if (result.frameType === "UNKNOWN") result.warnings.push("Missing or unrecognized frame type");
      if (result.frameType === "LIGHT" || result.frameType === "FLAT") {
         if (result.filter === "UNKNOWN") result.warnings.push("Missing filter");
      }
      if (result.exposureSeconds === null && (!result.isMaster||result.frameType==="DARK")) result.warnings.push("Missing exposure time");
      if (result.binX === null || result.binY === null) result.warnings.push("Missing binning");
      if (result.camera === "UNKNOWN") result.warnings.push("Missing camera name");
      if (result.frameType === "LIGHT" && (result.rightAscensionDeg === null || result.declinationDeg === null))
         result.warnings.push("Missing pointing coordinates");

      if (result.frameType === "DARK") {
         result.calibrationGroup = ["DARK", "EXP" + exposureKey(result.exposureSeconds)].join("|");
      } else if (result.frameType === "DARK_FLAT") {
         result.calibrationGroup = ["DARK_FLAT", "EXP" + exposureKey(result.exposureSeconds)].join("|");
      } else if (result.frameType === "FLAT") {
         result.calibrationGroup = ["FLAT", safeKey(result.filter), "EXP" + exposureKey(result.exposureSeconds)].join("|");
      } else if (result.frameType === "BIAS") {
         result.calibrationGroup = ["BIAS", "EXP" + exposureKey(result.exposureSeconds)].join("|");
      } else if (result.frameType === "LIGHT") {
         result.calibrationGroup = ["LIGHT", safeKey(result.filter), "EXP" + exposureKey(result.exposureSeconds)].join("|");
         result.integrationGroup = result.calibrationGroup;
      }
      assignFilter(result,filterOverride);
      return result;
   }

   function discoverFiles(root, output) {
      const find = new FileFind;
      if (!find.begin(canonicalPath(root) + "/*"))
         return;
      do {
         if (find.name === "." || find.name === "..")
            continue;
         const path = canonicalPath(root) + "/" + find.name;
         if (find.isDirectory)
            discoverFiles(path, output);
         else if (isSupportedImage(path))
            output.push(canonicalPath(path));
      } while (find.next());
      find.end();
   }

   function uniqueSorted(paths) {
      let seen = {};
      let result = [];
      for (let i = 0; i < paths.length; ++i) {
         const path = canonicalPath(paths[i]);
         const key = path.toLowerCase();
         if (seen[key] === undefined) {
            seen[key] = true;
            result.push(path);
         }
      }
      result.sort();
      return result;
   }

   function summarize(frames) {
      let byType = { LIGHT: 0, DARK: 0, FLAT: 0, BIAS: 0, DARK_FLAT: 0, UNKNOWN: 0 };
      let byFilter = {};
      let warningCount = 0;
      for (let i = 0; i < frames.length; ++i) {
         byType[frames[i].frameType] = (byType[frames[i].frameType] || 0) + 1;
         if (frames[i].frameType === "LIGHT")
            byFilter[frames[i].filter] = (byFilter[frames[i].filter] || 0) + 1;
         warningCount += frames[i].warnings.length;
      }
      return { byType: byType, lightByFilter: byFilter, warningCount: warningCount };
   }

   function saveJson(path, object) {
      const file = new File;
      file.createForWriting(path);
      try {
         file.outText(JSON.stringify(object, null, 2));
      } finally {
         file.close();
      }
   }

   function readJson(path) {
      return JSON.parse(File.readTextFile(canonicalPath(path)));
   }

   function StageTimer(jobId) {
      this.jobId = jobId;
      this.entries = [];
      this.activeStage = "";
      this.startedAt = 0;
   }

   StageTimer.prototype.start = function (stage) {
      this.finish("COMPLETE", false);
      this.activeStage = stage;
      this.startedAt = (new Date()).getTime();
      betaOperation(this.jobId+"/"+stage,"");
      console.noteln("<end><cbr>Stage started: " + this.jobId + " / " + stage);
      checkpointRunLog();
   };

   StageTimer.prototype.finish = function (status, checkpoint) {
      if (this.activeStage.length === 0)
         return;
      const elapsed = (new Date()).getTime() - this.startedAt;
      this.entries.push({ stage: this.activeStage, status: status, elapsedMilliseconds: elapsed });
      console.noteln("<end><cbr>Stage timing: " + this.jobId + " / " + this.activeStage +
         " / " + status + " / " + formatDuration(elapsed));
      this.activeStage = "";
      if (checkpoint !== false)
         checkpointRunLog();
   };

   function logDirectory(project,tail){
      const dir=projectOutputPath(project,"logs"+(tail?"/"+tail:""));
      ensureDirectory(dir);return dir;
   }
   function chunkLogDirectory(project,job,revision){
      return logDirectory(project,"internal/chunks/"+safeKey(job.jobId)+"/"+safeKey(revision));
   }
   function ensureDirectory(path) {
      const directory = requireAbsoluteFilesystemPath(path, "Directory");
      if (File.directoryExists(directory))
         return;
      const parentRaw = parentDirectory(directory);
      const parent = parentRaw && String(parentRaw).trim().length > 0 ? canonicalPath(parentRaw) : "";
      if (parent.length > 0 && parent !== directory && !File.directoryExists(parent))
         ensureDirectory(parent);
      File.createDirectory(directory);
   }

   function fileBaseName(path) {
      const normalized = canonicalPath(path);
      const slash = normalized.lastIndexOf("/");
      const name = slash >= 0 ? normalized.substring(slash + 1) : normalized;
      const dot = name.lastIndexOf(".");
      return dot > 0 ? name.substring(0, dot) : name;
   }

   function displayFileName(path) {
      const normalized = canonicalPath(path);
      const slash = normalized.lastIndexOf("/");
      return slash >= 0 ? normalized.substring(slash + 1) : normalized;
   }

   let sourceFileLocations = {};
   let sourceOriginalIdentities = {};

   function sourceInputPaths(manifest) {
      const paths=(manifest.frames || []).map(function(frame){return frame.path;});
      (manifest.integrationPlan || []).forEach(function(job){
         Array.prototype.push.apply(paths,job.lightPaths || []);
         const calibration=job.calibrationInputs || {};
         ["darkPaths","flatPaths","flatDarkPaths","biasPaths"].forEach(function(key){Array.prototype.push.apply(paths,calibration[key] || []);});
      });
      return uniqueSorted(paths);
   }

   function validatedSourceLocations(manifest) {
      const locations=manifest.sourceFileLocations || {},allowed={},result={},targets={};
      if(typeof locations!=="object" || Array.isArray(locations))throw new Error("Invalid source relocation table.");
      sourceInputPaths(manifest).forEach(function(path){allowed[canonicalPath(path).toLowerCase()]=path;});
      Object.keys(locations).forEach(function(key){
         if(!Object.prototype.hasOwnProperty.call(allowed,key))throw new Error("Relocation refers to an unknown source: "+key);
         if(typeof locations[key]!=="string" || !isAbsoluteFilesystemPath(locations[key].replace(/\\/g,"/")))
            throw new Error("Relocated source must be an absolute file path: "+key);
         const target=requireAbsoluteFilesystemPath(locations[key],"Relocated source");
         if(displayFileName(target).toLowerCase()!==displayFileName(allowed[key]).toLowerCase())
            throw new Error("Relocation must preserve the original filename: "+allowed[key]);
         const physical=target.toLowerCase();
         if(targets[physical] && targets[physical]!==key)throw new Error("Two original sources cannot share one relocated file: "+target);
         targets[physical]=key;result[key]=target;
      });
      const allTargets={};
      Object.keys(allowed).forEach(function(key){
         const physical=canonicalPath(result[key] || allowed[key]).toLowerCase();
         if(allTargets[physical] && allTargets[physical]!==key)throw new Error("Two original sources cannot share one relocated file: "+physical);
         allTargets[physical]=key;
      });
      return result;
   }

   function installSourceLocations(manifest) {
      sourceFileLocations=manifest?validatedSourceLocations(manifest):{};
      sourceOriginalIdentities={};
      if(manifest)sourceInputPaths(manifest).forEach(function(path){sourceOriginalIdentities[canonicalPath(path).toLowerCase()]=canonicalPath(path);});
   }

   function resolveInputPath(path) {
      const logical=canonicalPath(path),key=logical.toLowerCase();
      return Object.prototype.hasOwnProperty.call(sourceFileLocations,key)?sourceFileLocations[key]:logical;
   }

   function inputSourceIdentity(path) {
      const physical=canonicalPath(path),keys=Object.keys(sourceFileLocations);
      for(let i=0;i<keys.length;++i)if(samePath(sourceFileLocations[keys[i]],physical))return sourceOriginalIdentities[keys[i]] || physical;
      return physical;
   }

   function inputLocationDescription(path) {
      const physical=resolveInputPath(path);
      return samePath(path,physical)?physical:physical+" (saved source: "+path+")";
   }

   function relocationMetadataMismatch(expected,actual) {
      const numeric=["width","height","binX","binY","exposureSeconds","gain","offset"];
      for(let i=0;i<numeric.length;++i){
         const key=numeric[i],value=expected[key];
         if(value!==null && value!==undefined && isFinite(value) &&
            (actual[key]===null || actual[key]===undefined || !isFinite(actual[key]) || Math.abs(Number(value)-Number(actual[key]))>(key==="exposureSeconds"?0.001:1e-6)))return key+" differs";
      }
      const strings=["camera","filter","dateObs"];
      for(let i=0;i<strings.length;++i){
         const key=strings[i],value=String(expected[key] || "");
         if(value && value!=="UNKNOWN" && value!==String(actual[key] || ""))return key+" differs";
      }
      return "";
   }

   function proposeSourceRelocation(manifest,candidatePaths,readMetadata,exists) {
      const current=validatedSourceLocations(manifest),byName={},byPath={},issues=[],matches=[];
      (manifest.frames || []).forEach(function(frame){byPath[canonicalPath(frame.path).toLowerCase()]=frame;});
      uniqueSorted(candidatePaths).forEach(function(path){
         if(!isSupportedImage(path))return;
         const name=displayFileName(path).toLowerCase();
         if(!byName[name])byName[name]=[];
         byName[name].push(path);
      });
      const paths=sourceInputPaths(manifest),availableTargets={};let missing=0;
      paths.forEach(function(path){const key=canonicalPath(path).toLowerCase(),physical=current[key] || canonicalPath(path);
         if(exists(physical))availableTargets[physical.toLowerCase()]=key;});
      paths.forEach(function(path,index){
         const key=canonicalPath(path).toLowerCase(),physical=current[key] || canonicalPath(path);
         if(exists(physical))return;
         ++missing;
         const candidates=byName[displayFileName(path).toLowerCase()] || [];
         function reject(reason){issues.push({source:path,reason:reason});}
         if(candidates.length!==1){reject(candidates.length?"Ambiguous filename: multiple candidates":"Filename not found in selected folder");return;}
         const target=candidates[0],expected=byPath[key];
         if(!expected){reject("No saved frame metadata available to verify this source");return;}
         if(availableTargets[target.toLowerCase()] && availableTargets[target.toLowerCase()]!==key){reject("Candidate is already assigned to another source");return;}
         try {
            const actual=readMetadata(target,importAssignment(expected),expected.filterOverride);
            const mismatch=relocationMetadataMismatch(expected,actual);
            if(mismatch){reject("Metadata check failed: "+mismatch);return;}
            matches.push({source:path,target:target});
         } catch(error){reject("Cannot verify candidate: "+error);}
         if(index%25===0)processEvents();
      });
      // Reject both sides of a collision rather than depending on input order.
      const counts={};matches.forEach(function(match){const key=match.target.toLowerCase();counts[key]=(counts[key]||0)+1;});
      const verified=matches.filter(function(match){
         if(counts[match.target.toLowerCase()]===1)return true;
         issues.push({source:match.source,reason:"Candidate matches more than one original source"});return false;
      });
      const next=Object.assign({},current);
      verified.forEach(function(match){next[canonicalPath(match.source).toLowerCase()]=canonicalPath(match.target);});
      return {missing:missing,matches:verified,issues:issues,locations:next};
   }

   function fileExists(path) {
      return File.exists(resolveInputPath(path));
   }

   function outputPathForInput(inputPath, outputDirectory, prefix, postfix, extension) {
      return canonicalPath(outputDirectory) + "/" + prefix + fileBaseName(inputPath) + postfix + extension;
   }

   function stableHashText(text) {
      let hash = 2166136261;
      const value = String(text);
      for (let i = 0; i < value.length; ++i) {
         hash ^= value.charCodeAt(i);
         hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
      }
      let token = (hash >>> 0).toString(16).toUpperCase();
      while (token.length < 8)
         token = "0" + token;
      return token;
   }

   function writeTextFile(path, text) {
      ensureDirectory(parentDirectory(path));
      const file = new File;
      file.createForWriting(canonicalPath(path));
      try {
         file.outText(String(text));
      } finally {
         file.close();
      }
   }

   function runLogTimestamp() {
      const stamp = (new Date()).toISOString().replace(/[^0-9]/g, "");
      return stamp.substring(0, 14);
   }

   function consoleLogTextString(finalize) {
      try {
         const bytes = finalize ? console.endLog() : console.logText();
         return bytes && typeof bytes.toString === "function" ? bytes.toString() : String(bytes || "");
      } catch (error) {
         return "[Unable to read PixInsight console log: " + String(error) + "]\n";
      }
   }

   // Public Beta 18 operational support. Existing integration and projection recipes retained.
   let betaRun=null,betaCancelRequested=false,betaCheckpointBusy=false,betaLastCheckpointAt=0;
   let betaLastConsoleText='',betaWarnedLogWrite=false;
   const BETA_BUILD_FINGERPRINT='e5fbe2d7a9a736bfbb76a3a489b99dba0ffb648970b160f0462a528fff3e2868';

   function betaValue(fn) {try {const v=fn();return v===undefined||v===null||typeof v==='function'?'unavailable':v;}catch(e){return 'unavailable: '+String(e);}}
   function betaError(error) {return {message:String(error),name:betaValue(function(){return error.name;}),stack:betaValue(function(){return error.stack;}),line:betaValue(function(){return error.lineNumber;})};}
   function betaOutcome(error) {return betaCancelRequested||/user (?:cancel|abort)|stop requested|abort requested/i.test(String(error))?'CANCELED':'FAILED';}
   function betaMemory() {return betaValue(function(){return System.physicalMemoryStatus();});}
   // Runtime resource policy. Decisions are sampled at operation/batch boundaries;
   // no script can reclaim native allocations while a blocking process is running.
   let resourceState={geometry:{},workerCaps:{},integrationSerial:false};
   function resourceSnapshot() {
      const raw=betaMemory(),positive=function(v){return typeof v==='number'&&isFinite(v)&&v>0?v:null;};
      const total=raw&&positive(raw.totalBytes),available=raw&&typeof raw.availableBytes==='number'&&isFinite(raw.availableBytes)&&raw.availableBytes>=0?raw.availableBytes:null;
      let cpus=1;
      try {const c=System.cpuInfo();cpus=positive(c.numberOfLogicalProcessors)||1;}catch(e){
         try{cpus=positive(System.numberOfProcessors)||positive(CoreApplication.numberOfProcessors)||1;}catch(other){}
      }
      return {totalBytes:total||null,availableBytes:available!==null&&(!total||available<=total)?available:null,processors:Math.max(1,Math.floor(cpus))};
   }
   function resourceGeometry(paths) {
      if(paths&&paths.length){
         const path=paths[0],key=canonicalPath(path);
         if(resourceState.geometry[key])return resourceState.geometry[key];
         try {const h=betaHeader(resolveInputPath(path));
            const bytes=h.width*h.height*Math.max(1,h.channels)*4;
            if(bytes>0&&isFinite(bytes))return resourceState.geometry[key]={imageBytes:bytes,width:h.width,height:h.height,channels:h.channels,source:'First input header; float32 working samples'};
         }catch(e){}
      }
      return {imageBytes:64*1024*1024*4,width:8192,height:8192,channels:1,source:'Conservative 64 Mi-pixel estimate; header unavailable'};
   }
   function resourcePlan(kind,geometry,count,snapshot,retry) {
      const MiB=1024*1024,GiB=1024*MiB,s=snapshot||resourceSnapshot(),image=geometry.imageBytes;
      const reserve=s.totalBytes?Math.max(2*GiB,s.totalBytes*.20):2*GiB;
      const headroom=s.availableBytes!==null?Math.max(.5*GiB,s.availableBytes*.10):.5*GiB;
      let budget=s.availableBytes!==null?Math.max(0,s.availableBytes-reserve-headroom):null;
      // Keep the readiness test tied to actual free memory. Reduce buffers and concurrency separately.
      const shared=Math.max(256*MiB,image*(kind==='ImageIntegration'?4:kind==='LocalNormalization'?4:2));
      const perWorker=Math.max(512*MiB,image*(kind==='LocalNormalization'?12:kind==='StarAlignment'?10:kind==='ImageCalibration'?8:12));
      const normalMinimum=shared+perWorker;
      // Low-memory integration: one reader, fixed small per-input buffers, bounded stack.
      // Account for output/rejection images, reader scratch, ALL input buffers, and the stack together.
      const level=kind==='ImageIntegration'?(resourceState.integrationLevel||0):0;
      const compact=kind==='ImageIntegration'&&(level>0||budget===null||budget<normalMinimum+512*MiB);
      const compactBuffer=Math.max(8,16/Math.pow(2,level));
      const compactStack=Math.max(64,256/Math.pow(2,level));
      const compactMinimum=shared+Math.max(256*MiB,2*image)+count*compactBuffer*MiB+compactStack*MiB;
      // For a short budget admit just one LN target, never a multi-wave target table.
      // Native 61 MP logs estimated six float planes per target; allow nine plus
      // the separate reference allowance. After a native OOM use the stricter estimate.
      const serialLN=kind==='LocalNormalization' && budget!==null && budget<normalMinimum && !retry && !resourceState.workerCaps.LocalNormalization;
      const serialLNWorker=Math.max(512*MiB,9*image);
      const minimum=serialLN?shared+serialLNWorker:compact?compactMinimum:normalMinimum;
      let workers=budget===null?1:Math.max(1,Math.floor((budget-shared)/perWorker));
      workers=Math.min(workers,Math.max(1,Math.floor(s.processors*.75)),Math.max(1,count),resourceState.workerCaps[kind]||Infinity);
      if(compact||serialLN)workers=1;
      const sufficient=budget===null||budget>=minimum;
      // Native reader estimates have underestimated peak memory in real logs.
      // Scale their automatic limit by conservative/native estimated bytes, and
      // bound the integration buffers explicitly so they can use a larger budget.
      const bufferMB=budget===null?8:Math.max(8,Math.min(64,Math.floor(budget*.12/Math.max(1,count)/MiB)));
      const nativeReaderBytes=image*4+bufferMB*MiB;
      const readerFraction=s.availableBytes?Math.max(.10,Math.min(.75,workers*nativeReaderBytes*.90/s.availableBytes)):.10;
      const buffers=bufferMB*MiB*Math.max(1,count);
      const nominalStack=budget===null?256:Math.min(1024*1024,Math.max(64,Math.floor(Math.max(64*MiB,budget-shared-buffers)*.65/MiB)));
      const stackMB=Math.max(64,Math.min(level?Math.floor(512/Math.pow(2,level-1)):2048,nominalStack));
      return {kind:kind,totalBytes:s.totalBytes,availableBytes:s.availableBytes,reserveBytes:reserve,volatileHeadroomBytes:headroom,
         workingBudgetBytes:budget,estimatedMinimumBytes:minimum,estimatedWorkerBytes:serialLN?serialLNWorker:perWorker,
         workers:workers,compactIntegration:compact,serialNormalization:serialLN,sufficient:sufficient,bufferSizeMB:compact?compactBuffer:Math.max(8,Math.min(bufferMB,64/Math.pow(2,level))),stackSizeMB:compact?compactStack:stackMB,
         readerMemoryFraction:Math.floor(readerFraction*100)/100,
         memoryLoadLimit:s.totalBytes?Math.max(.10,Math.min(.85,1-reserve/s.totalBytes)):.75,
         geometry:geometry,retry:retry===true,
         note:'Estimated working budget, not a hard process RAM cap. Re-sampled between native calls/batches; native calls cannot be preemptively shrunk.'};
   }
   function resourceRest(ms){
      if(typeof gc==="function")try{gc();}catch(e){}
      for(let n=0;n<ms;n+=250){
         processEvents();if(betaCancelRequested)throw Error("User canceled memory recovery.");
         if(typeof System!=="undefined"&&typeof System.msleep==="function")System.msleep(Math.min(250,ms-n));else if(typeof msleep==="function")msleep(Math.min(250,ms-n));else break;
      }
   }
   let ramMonitor=null;
   function serialReserveMargin(p){
      const eligible=p.kind==="StarAlignment"||p.kind==="LocalNormalization"&&p.serialNormalization||p.kind==="saveCroppedChannel";
      if(!eligible||p.sufficient||p.retry||p.workers!==1||!(p.totalBytes>0)||p.workingBudgetBytes===null)return;
      const G=1024**3,margin=Math.max(0,Math.min(.75*G,p.reserveBytes-Math.max(2*G,.18*p.totalBytes)));
      if(p.estimatedMinimumBytes>p.workingBudgetBytes+margin)return;
      const applied=p.estimatedMinimumBytes-p.workingBudgetBytes;
      p.reserveBytes-=applied;p.workingBudgetBytes+=applied;p.sufficient=true;p.serialReserveAdjustmentBytes=applied;
   }
   function readyPlan(make,canPause) {
      let plan=make(),waited=0,original=null;
      try{
         while(!plan.sufficient){
            // A cropped master is processed one filter at a time. After a
            // short wait, use the bounded serial margin for a small miss.
            if((canPause||plan.kind==="saveCroppedChannel")&&waited>=2)serialReserveMargin(plan);
            if(plan.sufficient)break;
            if(waited>=(canPause?60:12)){
               plan.waitLimitReached=true;
               console.warningln("RAM wait limit reached for "+plan.kind+"; stopping safely after "+waited+" polls.");
               break;
            }
            if(canPause && plan.totalBytes && plan.estimatedMinimumBytes>plan.totalBytes-Math.max(2*1024**3,plan.totalBytes*.18)-.5*1024**3)break;
            const msg="Waiting for RAM: "+plan.kind+" needs about "+((plan.estimatedMinimumBytes-plan.workingBudgetBytes)/1024**3).toFixed(2)+" GiB more usable memory. Poll "+(waited+1)+" of "+(canPause?60:12)+".";
            if(!waited||waited%12===0){console.warningln(msg);checkpointRunLog(true);}
            if(canPause&&ramMonitor){if(original===null)original=ramMonitor.operation_Label.text;ramMonitor.operation_Label.text=msg+" Will resume automatically; Stop is available.";}
            resourceRest(5000);++waited;plan=make();
            if(typeof msleep!=="function" && !(typeof System!=="undefined"&&typeof System.msleep==="function"))break;
         }
         plan.memoryWaitPolls=waited;
         if(waited)console.noteln("RAM gate: "+plan.kind+", "+waited+" polls, approximately "+(waited*5)+" seconds waiting; reserve adjustment "+((plan.serialReserveAdjustmentBytes||0)/1024**2).toFixed(0)+" MiB.");
         resourceDecision(plan);return plan;
      }finally{if(original!==null&&ramMonitor)ramMonitor.operation_Label.text=original;}
   }
   function resourceDecision(plan) {
      if(betaCancelRequested)throw new Error('User canceled: stop requested after current operation');
      if(betaRun){if(!betaRun.resourceDecisions)betaRun.resourceDecisions=[];plan.sampledAt=Date.now();plan.stage=betaRun.currentOperation&&betaRun.currentOperation.stage;betaRun.resourceDecisions.push(plan);}
      const GiB=1024*1024*1024,show=function(v){return v===null?'unknown':(v/GiB).toFixed(2)+' GiB';};
      console.noteln('<end><cbr>Adaptive RAM '+plan.kind+': available '+show(plan.availableBytes)+', reserve '+show(plan.reserveBytes)+
         ', work budget '+show(plan.workingBudgetBytes)+', estimated concurrent files '+plan.workers+(plan.serialNormalization?' (one normalization target per native call)':'')+(plan.compactIntegration?' (compact integration; '+plan.bufferSizeMB+' MiB/input, '+plan.stackSizeMB+' MiB stack)':'')+(plan.retry?' (allocation recovery)':''));
      if(!plan.sufficient){
         checkpointRunLog(true);
         const failure=new Error('Insufficient available RAM for the next '+plan.kind+' work unit while preserving background headroom (estimated minimum '+show(plan.estimatedMinimumBytes)+', usable budget '+show(plan.workingBudgetBytes)+'). '+
            'Completed outputs were kept. Close memory-heavy applications and run the same plan to resume.');
         failure.astroHogResourceFailure=true;throw failure;
      }
   }
   function resourceConfigure(process,plan) {
      process.useFileThreads=plan.workers>1;
      // The native overload factor has a minimum of 1; fractional worker caps
      // would be invalid. Bounded target tables enforce file-batch limits.
      if('fileThreadOverload' in process)process.fileThreadOverload=1;
      if(plan.kind==='ImageIntegration'){
         process.autoMemorySize=false;
         process.bufferSizeMB=plan.bufferSizeMB;
         process.stackSizeMB=plan.stackSizeMB;
         process.autoMemoryLimit=plan.readerMemoryFraction;
         if(resourceState.integrationSerial)process.useFileThreads=false;
      } else if(plan.kind==='LocalNormalization') {
         // Bounds the native estimator in addition to the target-table bound.
         process.autoMemoryLimit=plan.availableBytes?Math.max(.10,Math.min(.75,(plan.workers+.25)*plan.geometry.imageBytes*6/plan.availableBytes)):.25;
      }
      if('memoryLoadControl' in process)process.memoryLoadControl=true;
      if('memoryLoadLimit' in process)process.memoryLoadLimit=plan.memoryLoadLimit;
   }
   function resourceIsOOM(error,text) {
      return /out of memory|bad[_ ]alloc|not enough (?:storage|memory) (?:resources |is available )?to (?:process|allocate|complete)|insufficient (?:available |physical |system )?memory|unable to allocate|cannot allocate memory|failed to allocate|memory allocation (?:failed|failure)/i.test(String(error||'')+'\n'+String(text||''));
   }
   function resourceCheckNativeCancel(error,text) {
      if(betaCancelRequested||/user (?:cancel|abort)|abort requested|process aborted|aborted by user/i.test(String(error||'')+'\n'+String(text||''))){
         betaCancelRequested=true;throw new Error('User canceled native processing; completed outputs were kept.');
      }
   }
   function resourceAllocationError(kind,error) {
      const failure=new Error(kind+' could not allocate memory after bounded recovery. Completed files were kept. '+String(error||'See the native console diagnostics in this log.'));
      failure.astroHogResourceFailure=true;return failure;
   }
   function resourceConsole() {return consoleLogTextString(false);}
   function resourceExpectedOutput(process,inputPath,kind) {
      const extension=kind==='LocalNormalization'?'.xnml':(process.outputExtension||'.xisf');
      return outputPathForInput(inputPath,process.outputDirectory,process.outputPrefix||'',process.outputPostfix||'',extension);
   }
   function resourceRetireUnconfirmed(process,batch,before,kind) {
      const confirmed={};
      if(Array.isArray(process.outputData))process.outputData.forEach(function(row){
         if(Array.isArray(row)&&typeof row[0]==='string'&&row[0]&&(kind!=='LocalNormalization'||row[5]===true))confirmed[canonicalPath(row[0])]=true;
      });
      const complete=[];
      batch.forEach(function(row){
         const input=kind==='StarAlignment'?row[2]:row[1],output=resourceExpectedOutput(process,input,kind);
         if(!fileExists(output))return;
         if(confirmed[canonicalPath(output)]){
            let valid=false;try{if(kind==="LocalNormalization")valid=new FileInfo(output).size>0;else{const h=betaHeader(output);valid=h.width>0&&h.height>0;}}catch(e){}
            if(valid){complete.push(row);return;}
         }
         if(before[output])return;
         // Only this call's exact, newly generated deterministic outputs can be
         // removed after an allocation failure. Never touch pre-existing files.
         const root=canonicalPath(process.outputDirectory).replace(/\/+$/,'')+'/';
         if(canonicalPath(output).indexOf(root)!==0||samePath(input,output))throw new Error('Unsafe output encountered during memory recovery: '+output);
         File.remove(output);if(fileExists(output))throw new Error('Cannot retire incomplete output after memory failure: '+output);
      });
      return complete;
   }
   function localScaleFailure(text,error) {
      const nativeLines=String(text||"").split(/\r?\n/).filter(function(line){return /\*\*\* Error:/i.test(line);});
      const scale=/Unable to compute a valid scale estimate \(channel \d+\)/i;
      if(nativeLines.some(function(line){return !scale.test(line);}))return null;
      if(!nativeLines.length&&!scale.test(String(error||"")))return null;
      if(error && !scale.test(String(error)) && !/executeGlobal|process execution failed/i.test(String(error)))return null;
      const match=(nativeLines.join(" ")+" "+String(error||"")).match(scale);
      const failure=new Error(match[0]);failure.astroHogLocalScaleFailure=true;return failure;
   }
   function executeManagedFileBatch(process,label,field) {
      const rows=process[field].slice(),kind=label,queue=rows.slice();
      const paths=rows.map(function(row){return kind==='StarAlignment'?row[2]:row[1];});
      const geometry=resourceGeometry(paths);let recoveryCount=0,serialFailures=0,allSucceeded=true;
      try {
         while(queue.length){
            processEvents();
            const plan=readyPlan(()=>resourcePlan(kind,geometry,queue.length,null,recoveryCount>0),true);resourceConfigure(process,plan);
            const batchSize=kind==='LocalNormalization'?normalizationBatchLimit(plan,queue.length):plan.workers;
            plan.targetBatchSize=batchSize;
            if(kind==='LocalNormalization')console.noteln("LocalNormalization: "+batchSize+" targets share this reference fit; estimated "+plan.workers+" concurrent files.");
            const batch=queue.slice(0,batchSize),before={};
            batch.forEach(function(row){const path=resourceExpectedOutput(process,kind==='StarAlignment'?row[2]:row[1],kind);before[path]=fileExists(path);});
            process[field]=batch;
            const start=resourceConsole().length;let success=false,error=null;
            try {success=betaNative(process,label,function(){return process.executeGlobal();});}catch(e){error=e;}
            
            const text=resourceConsole().slice(start);
            resourceCheckNativeCancel(error,text);
            if(!resourceIsOOM(error,text)){
               if(kind==='LocalNormalization'){
                  const scaleFailure=localScaleFailure(text,error);
                  if(scaleFailure)throw scaleFailure;
               }
               if(success&&!error){queue.splice(0,batch.length);serialFailures=0;continue;}
               if(error){if(kind==='StarAlignment')error.astroHogFatalBatchFailure=true;throw error;}
               if(kind==='StarAlignment'){allSucceeded=false;queue.splice(0,batch.length);continue;}
               return false;
            }
            let complete;
            try{complete=resourceRetireUnconfirmed(process,batch,before,kind);}catch(cleanError){throw resourceAllocationError(kind,cleanError);}
            
            ++recoveryCount;
            complete.forEach(function(row){const i=queue.indexOf(row);if(i>=0)queue.splice(i,1);});
            if(!queue.length)break;
            if(batchSize===1&&!complete.length){if(++serialFailures>2)throw resourceAllocationError(kind,error);}
            else serialFailures=0;
            resourceState.workerCaps[kind]=Math.max(1,Math.floor(plan.workers/2));
            resourceRest(1000*Math.max(1,serialFailures));
            console.warningln('<end><cbr>Allocation recovery: preserving confirmed outputs and retrying pending '+kind+' targets with fewer concurrent files.');
            checkpointRunLog(true);
         }
         return allSucceeded;
      } finally {process[field]=rows;}
   }

   function resourceGuardAllocation(kind,bytes,wait) {
      return readyPlan(function(){const snapshot=resourceSnapshot();
      const reserve=snapshot.totalBytes?Math.max(2*1024**3,snapshot.totalBytes*.20):2*1024**3;
      const headroom=snapshot.availableBytes!==null?Math.max(.5*1024**3,snapshot.availableBytes*.1):.5*1024**3;
      const plan={kind:kind,totalBytes:snapshot.totalBytes,availableBytes:snapshot.availableBytes,reserveBytes:reserve,
         volatileHeadroomBytes:headroom,workingBudgetBytes:snapshot.availableBytes===null?null:Math.max(0,snapshot.availableBytes-reserve-headroom),
         estimatedMinimumBytes:bytes,workers:1,sufficient:snapshot.availableBytes===null||snapshot.availableBytes>=reserve+headroom+bytes,
         note:'Allocation-boundary estimate; unavailable memory telemetry cannot certify headroom.'};
      return plan;},wait===true);
   }
   function executeManagedIntegration(process,inputPaths) {
      const geometry=resourceGeometry(inputPaths);
      for(let attempt=0;attempt<5;++attempt){
         const before=windowIds();
         const plan=readyPlan(()=>resourcePlan('ImageIntegration',geometry,inputPaths.length,null,attempt>0),true);
         resourceConfigure(process,plan);
         const start=resourceConsole().length;let success=false,error=null;
         try {success=betaNative(process,'ImageIntegration',function(){return process.executeGlobal();});}catch(e){error=e;}
         if(success&&!error)return true;
         const text=resourceConsole().slice(start);resourceCheckNativeCancel(error,text);
         const oom=resourceIsOOM(error,text);
         if(oom)newWindows(before).forEach(function(win){if(!win.isNull)win.forceClose();});
         if(oom&&(attempt===4||(plan.compactIntegration&&plan.bufferSizeMB===8&&plan.stackSizeMB===64&&attempt>0)))throw resourceAllocationError('ImageIntegration',error);
         if(!oom){if(error)throw error;return false;}
         resourceState.integrationSerial=true;resourceState.workerCaps.ImageIntegration=1;resourceState.integrationLevel=Math.min(4,(resourceState.integrationLevel||0)+1);resourceRest(1500);
         console.warningln('<end><cbr>Allocation recovery: retrying the same complete integration with serial readers and smaller buffers; attempt '+(attempt+2)+'/5.');
         checkpointRunLog(true);
      }
      return false;
   }

   // Reuse the full, already-recovered registration set when a later stage
   // failed. This also preserves quarantine instead of repeating its RANSAC
   // retries on every integration/normalization resume.
   // Registration paths are in input order, minus explicit StarAlignment failures.
   // Never infer the source from the progress label or the OSC channel prefix.
   function validateRegisteredSet(result,inputs,directory){
      const skipped=new Set((result.failures||[]).map(f=>reportFrameKey(f.inputPath)));
      const sources=inputs.filter(p=>!skipped.has(reportFrameKey(p)));
      const ref=result.referencePath,paths=result.registeredPaths;
      if(sources.length!==paths.length||!sources.some(p=>samePath(p,ref)))
         throw Error("Registered source mapping is inconsistent: "+directory);
      const expected=betaHeader(resolveInputPath(ref)),attempted=new Set();
      function check(path){
         const h=betaHeader(path);
         if(h.channels!==1||h.width!==expected.width||h.height!==expected.height)
            throw Error("Unexpected registered geometry: "+path);
      }
      function repair(i,error){
         resourceCheckNativeCancel(error,"");
         if(resourceIsOOM(error,"")||error.astroHogResourceFailure||attempted.has(i))throw error;
         attempted.add(i);
         const path=paths[i],input=sources[i],parent=parentDirectory(path);
         const root=canonicalPath(directory);
         const basename=displayFileName(path),prefix=/^(B_|R\d+_|[FT]\d+A\d+_)/.exec(basename);
         if(!(samePath(parent,root)||samePath(parent,root+"/rescue_"+stableHashText(ref)))||
            !prefix||!samePath(path,outputPathForInput(input,parent,prefix[1],"_r",".xisf"))||
            inputs.some(p=>samePath(path,resolveInputPath(p))))
            throw Error("Refusing to replace an unverified registration path: "+path);
         const tag=String(Date.now()),backup=path+".invalid-"+tag;
         const tempPrefix="Fix"+tag+"_";
         console.warningln("Registration repair: "+path+"; bytes="+betaFileBytes(path)+"; source="+input+"; reason="+error);
         let opened=[];
         try{
            const src=betaHeader(resolveInputPath(input));
            if(src.channels!==1)throw Error("Invalid prepared source: "+input);
            if(fileExists(outputPathForInput(input,parent,tempPrefix,"_r",".xisf")))throw Error("Temporary filename already exists");
            const fitsPath=outputPathForInput(input,parent,tempPrefix,"_r",".fits");
            const tmp=outputPathForInput(input,parent,tempPrefix,"_r",".xisf");
            if(fileExists(fitsPath))throw Error("Repair staging path already exists.");
            const bytes=expected.width*expected.height*4;
            const disk=betaDisk(parent);
            console.noteln("Registration recovery: "+bytes+" pixel bytes; project storage "+JSON.stringify(disk));
            if(disk&&Number.isFinite(disk.availableBytes)&&disk.availableBytes<bytes*2+16777216)
               throw Error("Insufficient free space to stage and verify the replacement.");
            resourceGuardAllocation("Verify registration repair",bytes*2+268435456);
            // Repeating the same batch XISF writer can reproduce a header-only file.
            // Use single-target Float32 FITS then a separate image-window XISF save.
            if(samePath(input,ref))copyImageToOutput(input,tmp);
            else{
               const staged=registerOne(input,ref,parent,tempPrefix,prefix[1][0]==="T",true);
               if(!samePath(staged,fitsPath))throw Error("Unexpected staged registration path.");
               const size=betaFileBytes(staged);
               console.noteln("Registration FITS staging: "+size+" bytes; "+staged);
               if(typeof size==="number"&&size<bytes+2880)throw Error("Incomplete Float32 FITS write: "+size+" bytes. Check the project drive.");
               check(staged);
               copyImageToOutput(staged,tmp);
            }
            console.noteln("Registration XISF rewrite: "+betaFileBytes(tmp)+" bytes; "+tmp);
            check(tmp);
            try{
               opened=ImageWindow.open(tmp);
               if(!opened||opened.length!==1)throw Error("Replacement image could not be decoded.");
            }finally{(opened||[]).forEach(w=>{if(!w.isNull)w.forceClose();});}
            if(betaCancelRequested)throw Error("User canceled registration repair.");
            const exists=fileExists(path);
            if(exists)File.move(path,backup);
            try{File.move(tmp,path);}
            catch(e){if(exists&&!fileExists(path))File.move(backup,path);throw e;}
            if(!samePath(input,ref)&&fileExists(fitsPath))try{File.remove(fitsPath);}catch(cleanup){console.warningln("Retained verified repair staging file: "+fitsPath);}
            console.noteln("Verified and restored registered frame: "+path+(exists?" (previous file: "+backup+")":""));
         }catch(e){
            resourceCheckNativeCancel(e,"");
            if(resourceIsOOM(e,"")||e.astroHogResourceFailure)throw e;
            throw Error("Registration repair failed for "+path+" from "+input+". Check project disk space and file access. "+e);
         }
      }
      paths.forEach((p,i)=>{
         if(betaCancelRequested)throw Error("User canceled registration validation.");
         try{check(p);}catch(e){repair(i,e);}
      });
      result.repairUnreadable=repair;
      return result;
   }

   function registerImagesWithCache(paths,reference,directory,progress,index){
      const result=loadOrRegisterImages(paths,reference,directory,progress,index);
      return validateRegisteredSet(result,paths,directory);
   }
   function loadOrRegisterImages(paths,reference,directory,progress,index) {
      const marker=directory+'/registration-result.json';
      const signature=JSON.stringify({recipe:'REGISTRATION_RESULT_CACHE_1',compatibility:PROCESSING_COMPATIBILITY_VERSION,
         inputs:paths,reference:reference});
      try {
         if(fileExists(marker)){
            const cached=readJson(marker),r=cached.result;
            const root=canonicalPath(directory).replace(/\/+$/,'').toLowerCase()+'/';
            if(cached.signature===signature&&r&&r.registeredPaths.length&&r.referencePath&&
               r.registeredPaths.every(function(p){return canonicalPath(p).toLowerCase().indexOf(root)===0&&fileExists(p);})&&
               r.registeredPaths.length+(r.failures||[]).length===paths.length){

               console.noteln('<end><cbr>Reusing completed registration set: '+r.registeredPaths.length+' registered, '+(r.failures||[]).length+' quarantined; no repeated matching attempts.');
               if(progress)progress.updateOperation(index,'Reusing registration',paths.length,paths.length,'Registered outputs and quarantine restored');
               return r;
            }
         }
      }catch(e){console.warningln('<end><cbr>Registration cache unavailable; inspecting/rebuilding registration: '+e);}
      const result=registerImages(paths,reference,directory,progress,index);
      saveJson(marker,{signature:signature,result:result,completedUtc:(new Date()).toISOString()});
      return result;
   }

   let sampleReadAPI='unknown',sampleWriteAPI='unknown';
   function typedSampleAPIUnsupported(error) {return /type|argument|array|buffer|overload|signature/i.test(String(error))&&!resourceIsOOM(error,'');}
   function writeImageSamples(image,samples,rect,channel) {
      if(sampleWriteAPI!=='array'){
         const buffer=samples instanceof Float32Array||samples instanceof Float64Array?samples:Float64Array.from(samples);
         try {image.setSamples(buffer,rect,channel);sampleWriteAPI='typed';return;}
         catch(e){if(!typedSampleAPIUnsupported(e))throw e;sampleWriteAPI='array';}
      }
      image.setSamples(Array.from(samples),rect,channel);
   }

   function betaProcessSettings(process) {
      const source=String(typeof process.toSource==='function'?process.toSource():JSON.stringify(process));
      // Native toSource() includes read-only star-coordinate tables from the
      // preceding batch. These are results, not settings; one real run duplicated
      // 37 MiB of them and spent over an hour rewriting checkpoints.
      // Construct comment delimiters at runtime. Build 1695's preprocessor can
      // mistake adjacent slash characters inside a regex for a source comment.
      const open=String.fromCharCode(47,42),close=String.fromCharCode(42,47);
      const tag='Read-only properties',position=source.indexOf(tag);
      if(position<0)return source;
      const start=source.lastIndexOf(open,position),end=source.indexOf(close,position+tag.length);
      if(start<0||end<0)return source;
      const header=source.substring(start+open.length,position).split('*').join('').trim();
      if(header.length)return source;
      return source.substring(0,start)+open+' Read-only result tables omitted; selected output summaries and full native console are retained. '+close+source.substring(end+close.length);
   }
   function normalizationBatchLimit(plan,pending) {
      if(plan.serialNormalization)return Math.min(pending,1);
      let known=false;
      try{known=CoreApplication.versionMajor===1&&CoreApplication.versionMinor===9&&CoreApplication.versionRelease===4&&CoreApplication.versionBuild===1695;}catch(e){}
      if(!known || plan.retry || resourceState.workerCaps.LocalNormalization)return Math.min(pending,plan.workers);
      // A longer target list amortizes the reference fit; native autoMemoryLimit
      // still caps simultaneous files. Avoid extending the interval between RAM checks on tight machines.
      const GiB=1024*1024*1024;
      const waves=plan.workers>=2 && plan.totalBytes>=24*GiB && plan.workingBudgetBytes>=7*GiB ? 8 : 3;
      return Math.min(pending,24,waves*plan.workers);
   }
   function photometryRepairJobs(previous,panels) {
      if(!previous)return [];
      const existing=(previous.astrometryRepairs||[]).filter(function(id){return panels.some(function(p){return p.jobId===id;});});
      if(previous.status!=='FAILED')return existing;
      const failures=previous.photometryFailures||[];
      if(failures.length)return Array.from(new Set(existing.concat([].concat.apply([],failures.map(f=>f.isolatedJobs||[])).filter(id=>panels.some(p=>p.jobId===id)))));
      const failure=previous.photometryFailure;
      if(failure&&Array.isArray(failure.isolatedJobs))return Array.from(new Set(existing.concat(failure.isolatedJobs.filter(function(id){return panels.some(function(p){return p.jobId===id;});}))));
      // Migrate Beta 4's unstructured error without guessing other panels.
      const match=String(previous.error||'').match(/(\w+) photometric matching:[\s\S]*?graph is disconnected: panel (\d+)/i);
      if(!match)return existing;
      const group=panels.filter(function(p){return p.filter===match[1];});
      const panel=group[Number(match[2])-1];return Array.from(new Set(existing.concat(panel?[panel.jobId]:[])));
   }
   function finalCanvasGeometry(value) {
      const out={};CANVAS_FIELDS.forEach(function(k){out[k]=value[k];});return out;
   }
   function sameFinalMosaicCache(saved,expected) {
      const a=Object.assign({},saved,{canvas:finalCanvasGeometry(saved.canvas||{})});
      const b=Object.assign({},expected,{canvas:finalCanvasGeometry(expected.canvas||{})});
      // The result remains on disk for inspection; approval is not a future skip decision.
      if(saved.weights && (saved.weights.omittedPhotometryPanels||[]).length)return false;
      return sameMosaicCache(a,b);
   }
   function mosaicMasterOriginMatches(master,markerPath,marker,filter) {
      if(!marker||!marker.masterPath||canonicalPath(marker.masterPath)!==canonicalPath(master)||!marker.completedUtc||
         !fileExists(master+".astrohog-origin.json"))return false;
      try{
         const origin=readJson(master+".astrohog-origin.json");
         return origin.markerPath===canonicalPath(markerPath)&&origin.completedUtc===marker.completedUtc&&
            origin.recipeVersion===marker.recipeVersion&&origin.bytes===betaFileBytes(master);
      }catch(e){return false;}
   }

   function reusablePreviousFilter(previous,filter,expected,project) {
      if(!previous)return null;
      const prior=(previous.filters||[]).concat(previous.retainedFilterCaches||[]).filter(function(f){return f.filter===filter&&f.coveragePath;})[0];
      if(!prior)return null;
      try {
         const directory=assertProjectOutputPath(project,parentDirectory(prior.coveragePath));
         const marker=directory+'/final-master.json';
         if(!fileExists(marker))return null;
         const saved=readJson(marker);
         if(!sameFinalMosaicCache(saved,expected))return null;
         const master=assertProjectOutputPath(project,saved.masterPath);
         if(!fileExists(master)||!fileExists(prior.coveragePath)||expected.generateDiagnosticMaps&&(!prior.weightMapPath||!fileExists(prior.weightMapPath)))return null;
         if(!mosaicMasterOriginMatches(master,marker,saved,filter))return null;
         return {directory:directory,marker:marker,master:master,coverage:prior.coveragePath,weight:prior.weightMapPath};
      }catch(e){console.warningln('<end><cbr>Previous '+filter+' final cache was not reusable: '+e);return null;}
   }
   function mosaicFilterSort(a,b) {
      const order=['SII','OIII','HA','R','G','B'];
      const ai=order.indexOf(a),bi=order.indexOf(b);
      return (ai<0?99:ai)-(bi<0?99:bi)||a.localeCompare(b);
   }

   function betaDisk(path) {
      return betaValue(function(){
         if(typeof File.availableSpace==='function'){const bytes=File.availableSpace(path);return {availableBytes:typeof bytes==='number'&&isFinite(bytes)&&bytes>=0?bytes:'unavailable',source:'File.availableSpace'};}
         if(typeof System!=='undefined' && typeof System.fileSystemSpace==='function')return System.fileSystemSpace(path);
         return 'unavailable';
      });
   }
   // PJSR timers cannot sample inside synchronous native calls. On Windows a
   // direct child follows its verified parent PID, never a name-based PID guess.
   // It writes only numbers/status; no project strings are evaluated as shell code.
   let perfSession=null;
   function perfCommand(prefix) {
      const units=[];
      for(let n=0;n<prefix.length;++n)units.push(prefix.charCodeAt(n));
      return [
         "$ErrorActionPreference='Stop'",
         "$ProgressPreference='SilentlyContinue'",
         "$base=-join [char[]]@(__PATH__)",
         "$flag=$base+'.active'",
         "function emit($o) {",
         "  $line=(ConvertTo-Json -InputObject $o -Compress)+[Environment]::NewLine",
         "  for($i=0;$i -lt 3;$i++){",
         "    try { [IO.File]::AppendAllText($base+'.tmp',$line,[Text.Encoding]::ASCII); return }",
         "    catch { Start-Sleep -Milliseconds 80 }",
         "  }",
         "}",
         "function counter($class,$filter) {",
         "  try { Get-CimInstance -ClassName $class -Filter $filter -OperationTimeoutSec 3 -ErrorAction Stop } catch { return $null }",
         "}",
         "function nowms { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }",
         "try {",
         "  if(!(Test-Path -LiteralPath $flag)){exit}",
         "  $self=counter Win32_Process ('ProcessId='+$PID)",
         "  if(!$self){emit @{status='Cannot identify sampler parent'};exit}",
         "  $p=Get-Process -Id $self.ParentProcessId",
         "  if($p.ProcessName -notlike 'PixInsight*'){emit @{status='Parent is not PixInsight'};exit}",
         "  $procId=$p.Id",
         "  $cpuCount=[Environment]::ProcessorCount",
         "  $drive=$base.Substring(0,2)",
         "  $localDrive=$drive -match '^[A-Za-z]:$'",
         "  $gpuPrefix='pid_'+$procId+'_'",
         "  $gpuFilter='Name LIKE '+[char]39+$gpuPrefix+'%'+[char]39",
         "  $deadline=[DateTime]::UtcNow.AddHours(48)",
         "  emit @{status='Sampling';pid=$procId;cores=$cpuCount}",
         "  while([IO.File]::Exists($flag) -and !$p.HasExited -and [DateTime]::UtcNow -lt $deadline){",
         "    $watch=[Diagnostics.Stopwatch]::StartNew()",
         "    $p.Refresh()",
         "    if($p.HasExited){break}",
         "    $s=@{t=(nowms);cpu=$p.TotalProcessorTime.TotalMilliseconds;ram=$p.WorkingSet64;priv=$p.PrivateMemorySize64}",
         "    $io=counter Win32_Process ('ProcessId='+$procId)",
         "    if($null -ne $io.ReadTransferCount){$s.r=$io.ReadTransferCount}",
         "    if($null -ne $io.WriteTransferCount){$s.w=$io.WriteTransferCount}",
         "    $os=counter Win32_OperatingSystem 'Primary=True'",
         "    if($null -ne $os.FreePhysicalMemory){$s.freeKB=$os.FreePhysicalMemory}",
         "    $sys=counter Win32_PerfFormattedData_PerfOS_Processor ('Name='+[char]39+'_Total'+[char]39)",
         "    if($null -ne $sys.PercentProcessorTime){$s.sys=$sys.PercentProcessorTime}",
         "    if($localDrive){",
         "      $disk=counter Win32_PerfFormattedData_PerfDisk_LogicalDisk ('Name='+[char]39+$drive+[char]39)",
         "      if($null -ne $disk.PercentIdleTime){$s.busy=100-[Math]::Min(100.0,[double]$disk.PercentIdleTime)}",
         "      if($null -ne $disk.DiskReadBytesPersec){$s.dr=$disk.DiskReadBytesPersec}",
         "      if($null -ne $disk.DiskWriteBytesPersec){$s.dw=$disk.DiskWriteBytesPersec}",
         "      try { $s.space=([IO.DriveInfo]::new($drive)).AvailableFreeSpace } catch {}",
         "    }",
         "    $engines=counter Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine $gpuFilter",
         "    foreach($g in $engines){",
         "      if($g -and $g.Name.StartsWith($gpuPrefix) -and $null -ne $g.UtilizationPercentage){",
         "        if($null -eq $s.gpu -or $s.gpu -lt $g.UtilizationPercentage){$s.gpu=$g.UtilizationPercentage}",
         "      }",
         "    }",
         "    $gpuMem=counter Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory $gpuFilter",
         "    foreach($gm in $gpuMem){",
         "      if($gm -and $gm.Name.StartsWith($gpuPrefix) -and $null -ne $gm.DedicatedUsage){",
         "        $s.vram=[double]$s.vram+[double]$gm.DedicatedUsage",
         "      }",
         "    }",
         "    if(![IO.File]::Exists($flag)){break}",
         "    emit $s",
         "    while($watch.ElapsedMilliseconds -lt 10000 -and [IO.File]::Exists($flag) -and !$p.HasExited){Start-Sleep -Milliseconds 400}",
         "  }",
         "  if([DateTime]::UtcNow -ge $deadline){emit @{status='48 hour limit reached'}}",
         "} catch { emit @{status=('Sampler stopped: '+$_.Exception.GetType().Name)} }"
      ].join("\n").replace("__PATH__",units.join(","));
   }
   function perfMark(stage) {
      if(!perfSession)return;
      const marks=perfSession.marks,now=Date.now();
      const key=String(stage||'startup').slice(0,110);
      if(!marks.length||marks[marks.length-1].key!==key)marks.push({t:now,key:key});
   }
   function perfStageAt(ctx,time) {
      const m=ctx.marks;
      let lo=0,hi=m.length;
      while(lo<hi){const mid=(lo+hi)>>1;if(m[mid].t<=time)lo=mid+1;else hi=mid;}
      return lo-1;
   }
   function perfNumber(x){return typeof x==='number'&&isFinite(x)&&x>=0;}
   function perfRound(x){return Math.round(x*100)/100;}
   function perfAdd(bucket,metric,value,weight,style) {
      if(!perfNumber(value))return;
      const a=bucket.stats[metric]||(bucket.stats[metric]={sum:0,duration:0});
      a.sum+=weight*value;a.duration+=weight;
      if(style!=='peak'&&style!=='min')bucket.row[metric+'Avg']=perfRound(a.sum/a.duration);
      const field=metric+(style==='min'?'Min':'Peak');
      if(style!=='mean')bucket.row[field]=perfRound(a.extreme=a.extreme===undefined?value:
         (style==='min'?Math.min:Math.max)(a.extreme,value));
   }
   function perfRecord(ctx,s) {
      const report=ctx.report;
      if(typeof s.status==='string'){
         report.status=s.status.slice(0,100);
         if(perfNumber(s.pid)&&s.cores>0){report.pixInsightPid=s.pid;report.logicalCPUs=s.cores;}
         return;
      }
      if(!perfNumber(s.t)||!perfNumber(s.cpu)||!perfNumber(s.ram)||!report.logicalCPUs){++report.badRecords;return;}
      const prior=ctx.prior,dt=prior?s.t-prior.t:0;
      if(prior&&dt<=0){++report.badRecords;return;}
      const index=perfStageAt(ctx,s.t);
      let stage=index<0?'startup':ctx.marks[index].key;
      if(!ctx.buckets[stage]&&ctx.n>=299)stage='other stages';
      if(!ctx.buckets[stage]){
         const row={stage:stage,samples:0};report.stages.push(row);
         ctx.buckets[stage]={row:row,stats:{}};++ctx.n;
      }
      const MiB=1048576,bucket=ctx.buckets[stage];
      const intervalOK=dt>0&&dt<=30000;
      const sameStage=intervalOK&&perfStageAt(ctx,prior.t)===index;
      report.lastSampleUtc=new Date(s.t).toISOString();
      if(dt>30000)++report.gaps;
      [ctx.all,bucket].forEach(function(b){
         ++b.row.samples;
         perfAdd(b,'piRamMiB',s.ram/MiB,1);
         if(perfNumber(s.priv))perfAdd(b,'piPrivateMiB',s.priv/MiB,1,'peak');
         if(perfNumber(s.gpu))perfAdd(b,'piGpuPct',s.gpu,1);
         if(perfNumber(s.vram))perfAdd(b,'piDedicatedGpuMiB',s.vram/MiB,1,'peak');
         if(perfNumber(s.sys))perfAdd(b,'hostCpuPct',s.sys,1,'mean');
         if(perfNumber(s.freeKB))perfAdd(b,'hostFreeMiB',s.freeKB/1024,1,'min');
         if(perfNumber(s.busy))perfAdd(b,'driveBusyPct',s.busy,1,'mean');
         if(perfNumber(s.dr))perfAdd(b,'driveReadMiBs',s.dr/MiB,1,'mean');
         if(perfNumber(s.dw))perfAdd(b,'driveWriteMiBs',s.dw/MiB,1,'mean');
         if(perfNumber(s.space))perfAdd(b,'driveFreeGiB',s.space/(1024*MiB),1,'min');
         // Never charge a counter difference spanning two steps to the latter.
         if(!intervalOK||(b!==ctx.all&&!sameStage))return;
         b.row.measuredSec=perfRound((b.row.measuredSec||0)+dt/1000);
         perfAdd(b,'piCpuPct',100*(s.cpu-prior.cpu)/(dt*report.logicalCPUs),dt);
         if(perfNumber(s.r)&&perfNumber(prior.r))perfAdd(b,'piReadMiBs',(s.r-prior.r)*1000/(dt*MiB),dt,'mean');
         if(perfNumber(s.w)&&perfNumber(prior.w))perfAdd(b,'piWriteMiBs',(s.w-prior.w)*1000/(dt*MiB),dt,'mean');
      });
      ctx.prior=s;
   }
   function perfPoll(final) {
      const ctx=perfSession;
      if(!ctx||!ctx.base||(!final&&Date.now()-ctx.lastPoll<60000))return;
      ctx.lastPoll=Date.now();
      try{
         const path=ctx.base+'.tmp';
         if(!fileExists(path)){
            if(!final&&ctx.lastPoll-ctx.marks[0].t>60000&&!ctx.warned){
               ctx.warned=true;
               console.warningln('No Windows performance samples yet; continuing processing. See performanceSampling in the log.');
            }
            return;
         }
         // ASCII append-only spool, bounded by the sampler timeout. Retain an
         // incomplete last line until its newline is visible in a later snapshot.
         const data=String(File.readTextFile(path));
         let end;
         while((end=data.indexOf('\n',ctx.offset))>=0){
            const line=data.slice(ctx.offset,end).trim();ctx.offset=end+1;
            if(line)try{perfRecord(ctx,JSON.parse(line));}catch(e){++ctx.report.badRecords;}
         }
      }catch(e){++ctx.report.readErrors;}
   }
   function perfStart(dialog) {
      if(perfSession||!betaRun)return;
      const r=betaRun.performanceSampling={status:'Disabled',overall:{samples:0},stages:[],badRecords:0,readErrors:0,gaps:0};
      try{
         if(!dialog.performance_CheckBox.checked)return;
         r.status='System memory snapshots only';
         if(!/windows/i.test(String(CoreApplication.platform))||typeof ExternalProcess==='undefined')return;
         const exe='C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
         if(!File.exists(exe)){r.status='Windows PowerShell unavailable';return;}
         const ctx=perfSession={report:r,all:{row:r.overall,stats:{}},buckets:Object.create(null),n:0,
            marks:[],offset:0,lastPoll:0,prior:null,proc:null,base:null};
         r.scope='pi = this PixInsight PID including other open work. RAM = working set; private = private commit. CPU % of host capacity. GPU = busiest reported engine. Process I/O includes cached/device/network traffic. drive = entire project volume, all apps. MiBs = MiB/s.';
         r.sampling='10 s target. Samples and peaks are approximate. Omitted values are unknown. Short stages may have no samples. CPU and process I/O deltas crossing stages or >30 s gaps excluded from stage rates. Up to 299 named stages.';
         r.projectDrive=/^[a-z]:/i.test(betaRun.projectDirectory)?betaRun.projectDirectory.slice(0,2):'unavailable';
         perfMark(betaRun.currentOperation?betaRun.currentOperation.stage:'startup');
         const prefix=projectOutputPath(betaRun.projectDirectory,'logs/internal/perf-'+betaRun.runId+'-'+Math.floor(Math.random()*1e8));
         if(fileExists(prefix+'.active')||fileExists(prefix+'.tmp'))throw new Error('Sampler name collision');
         const command=perfCommand(prefix);
         if(command.length>30000)throw new Error('Sampler path too long');
         ctx.base=prefix;
         writeTextFile(prefix+'.active','AstroHog performance sampling');
         r.status='Awaiting Windows counters';
         const args=['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',command];
         if(typeof ExternalProcess==='function')ctx.proc=new ExternalProcess;
         if(ctx.proc&&typeof ctx.proc.start==='function'){
            ctx.proc.start(exe,args);
            if(typeof ctx.proc.waitForStarted==='function'&&ctx.proc.waitForStarted(2000)===false)r.status='PowerShell startup not confirmed';
         }else if(typeof ExternalProcess.startDetached==='function'){
            ctx.proc=null;
            if(ExternalProcess.startDetached(exe,args)===false)r.status='PowerShell did not start';
         }else r.status='External process launch unavailable';
      }catch(e){r.status='Sampler startup failed: '+String(e).slice(0,160);}
   }
   function perfStop() {
      const ctx=perfSession;
      if(!ctx)return;
      try{
         const r=ctx.report;
         if(ctx.base){
            try{if(fileExists(ctx.base+'.active'))File.remove(ctx.base+'.active');}catch(e){r.stopWarning='Cannot remove sampler stop token';}
            try{
               if(ctx.proc&&typeof ctx.proc.waitForFinished==='function'&&!ctx.proc.waitForFinished(1800)){
                  if(typeof ctx.proc.terminate==='function')ctx.proc.terminate();
                  r.stopWarning='Stopped waiting for sampler exit';
               }
            }catch(e){r.stopWarning='Sampler exit not confirmed';}
            perfPoll(true);
            try{if(fileExists(ctx.base+'.tmp'))File.remove(ctx.base+'.tmp');}catch(e){r.cleanupWarning='Sampler scratch file in logs/internal';}
         }
         if(r.status==='Sampling'){
            r.status=r.overall.samples?'Sampled':'No samples before end of run';
            if(ctx.prior&&Date.now()-ctx.prior.t>60000)r.status='Partial: samples stopped early';
         }
         if(r.status==='Awaiting Windows counters')r.status='No sampler response; check Windows policy or short run';
         if(r.overall.samples&&!perfNumber(r.overall.piGpuPctPeak))r.gpuNote='No per-PID GPU engine data; GPU usage unknown';
         console.noteln('<end><cbr>Performance: '+r.status+' ('+r.overall.samples+' samples). See performanceSampling in AstroHog-latest.log.');
      }catch(e){ctx.report.finalizationWarning='Incomplete sampler shutdown';}
      finally{perfSession=null;}
   }

   function betaEnvironment(project) {
      const host=typeof System!=='undefined'?System:null,hardware={};
      if(host){
         const allowed=/^(?:cpu|processor|logicalProcessor|numberOfProcessor|numberOfThread|threadCount|platform|operatingSystem|osVersion|architecture)/i;
         let names=[];try{names=Object.getOwnPropertyNames(host);}catch(e){}
         ['cpuModel','processorModel','numberOfProcessors','numberOfThreads','platform','operatingSystem','osVersion','architecture'].forEach(function(n){if(names.indexOf(n)<0)names.push(n);});
         names.filter(function(n){return allowed.test(n)&&!/serial|unique|identifier|hostName/i.test(n);}).forEach(function(n){
            const value=betaValue(function(){const v=host[n];if(n==='cpuId'&&typeof v==='function')return 'not queried: requires CPUID leaf/subleaf';return typeof v==='function'?(v.length===0?v.call(host):'unavailable: requires arguments'):v;});
            if(typeof value!=='function')hardware[n]=value;
         });
      }
      return {astroHogVersion:SCRIPT_VERSION,buildFingerprint:BETA_BUILD_FINGERPRINT,runtime:'PJSR V8',
         pixInsight:{major:betaValue(function(){return CoreApplication.versionMajor;}),minor:betaValue(function(){return CoreApplication.versionMinor;}),
            release:betaValue(function(){return CoreApplication.versionRelease;}),revision:betaValue(function(){return CoreApplication.versionRevision;}),
            build:betaValue(function(){return CoreApplication.versionBuild;}),full:betaValue(function(){return CoreApplication.versionString;}),
            platform:betaValue(function(){return CoreApplication.platform;}),processors:betaValue(function(){return CoreApplication.numberOfProcessors;})},
         hardware:hardware,physicalMemory:betaMemory(),projectDisk:betaDisk(project),
         measurementNote:'Unavailable fields were not exposed by this runtime. Memory is sampled, not a measured process peak. No hardware serial numbers are requested.'};
   }
   function betaSettings(dialog) {return {cosmeticCorrection:dialog.cosmetic_CheckBox.checked,hotSigma:CC_SIGMA,tryFlagged:dialog.tryFlagged_CheckBox.checked,proceedThroughBadImages:!dialog.tryFlagged_CheckBox.checked&&dialog.proceedBad_CheckBox.checked,performanceSampling:dialog.performance_CheckBox.checked,autoBlink:dialog.autoBlink_CheckBox.checked,openUncropped:dialog.uncropped_CheckBox.checked,autoOpen:dialog.autoOpen_CheckBox.checked,localNormalization:dialog.localNormalization_CheckBox.checked,
      cleanupAfterSuccess:dialog.cleanup_CheckBox.checked,optimizeCropRotation:dialog.rotateCrop_CheckBox.checked,
      gradientMono:dialog.gradientMono_CheckBox.checked,gradientColor:dialog.gradientColor_CheckBox.checked,gradientDegree:dialog.gradientDegree_SpinBox.value,
      generatePreviews:dialog.previewMosaics_CheckBox.checked,continueUnsolved:dialog.continueUnsolved_CheckBox.checked,allowIsolatedPanels:dialog.allowIsolated_CheckBox.checked,generateDiagnosticMaps:dialog.coverageMaps_CheckBox.checked,scaleOverride:dialog.scale_Edit.text};}
   function betaSafeLogWrite(path,text) {
      // Two-phase replacement: a failed write never truncates the last durable log.
      const next=path+'.next',previous=path+'.previous';
      writeTextFile(next,text);
      if(typeof File.move!=='function')throw new Error('Safe log replacement requires File.move');
      if(fileExists(previous))File.remove(previous);
      if(fileExists(path))File.move(path,previous);
      try {File.move(next,path);if(!fileExists(path))throw new Error('Log replacement did not create the destination');}catch(e){if(!fileExists(path)&&fileExists(previous))File.move(previous,path);throw e;}
      // Keep one prior complete checkpoint for a hard crash during the next rename.
   }
   function betaArchivePreviousLog(project,path) {
      if(!fileExists(path)&&fileExists(path+'.previous'))File.move(path+'.previous',path);
      if(!fileExists(path))return;
      const archive=projectOutputPath(project,'logs/archive');ensureDirectory(archive);
      const base=archive+'/AstroHog-'+runLogTimestamp();let target=base+'.log',n=1;
      while(fileExists(target))target=base+'-'+String(n++)+'.log';
      File.move(path,target);if(!fileExists(target))throw new Error('Could not archive the previous support log');
   }
   function betaLogText(consoleText) {
      const snapshot=betaRun?Object.assign({},betaRun,{elapsedMilliseconds:Date.now()-betaRun.startedAt,
         lastCheckpointUtc:(new Date()).toISOString(),lastSampledMemory:betaMemory()}):{};
      return 'ASTROHOG SINGLE-FILE SUPPORT LOG\nVersion: '+SCRIPT_VERSION+' '+SCRIPT_RELEASE+'\nOutcome: '+(snapshot.state||'UNKNOWN')+'\nRun ID: '+(snapshot.runId||'unavailable')+'\nElapsed ms: '+(snapshot.elapsedMilliseconds||0)+'\nLast operation: '+JSON.stringify(snapshot.currentOperation||null)+'\n'+(snapshot.error?'Error: '+snapshot.error.message+'\n':'')+'Private log (contains paths and metadata): '+activeRunLogPath+'\n'+
         'BEGIN_ASTROHOG_STATE_JSON\n'+JSON.stringify(snapshot,null,2)+'\nEND_ASTROHOG_STATE_JSON\n\n'+
         'BEGIN_PIXINSIGHT_CONSOLE\n'+consoleText+'\nEND_PIXINSIGHT_CONSOLE\n';
   }
   function checkpointRunLog(force) {
      if(!runLogCaptureActive||!activeRunLogPath||betaCheckpointBusy)return;
      if(force!==true && Date.now()-betaLastCheckpointAt<15000)return;
      betaCheckpointBusy=true;
      try {
         perfPoll(false);
         const text=consoleLogTextString(false);
         if(text.indexOf('[Unable to read PixInsight console log:')===0)throw new Error(text);
         const checkpointStarted=Date.now();
         betaLastConsoleText=text;betaSafeLogWrite(activeRunLogPath,betaLogText(text));betaLastCheckpointAt=Date.now();
         if(betaRun){if(!betaRun.logPerformance)betaRun.logPerformance={writes:0,elapsedMilliseconds:0};++betaRun.logPerformance.writes;betaRun.logPerformance.elapsedMilliseconds+=Date.now()-checkpointStarted;}
      }catch(e){
         if(betaRun)betaRun.loggingError=betaError(e);
         if(!betaWarnedLogWrite){betaWarnedLogWrite=true;console.warningln('<end><cbr>SUPPORT LOG WRITE FAILED; prior checkpoint retained: '+String(e));}
      }finally{betaCheckpointBusy=false;}
   }
   function beginRunLog(projectDirectory) {
      const directory=canonicalPath(projectDirectory);
      if(!File.directoryExists(directory))throw new Error('Project directory does not exist: '+directory);
      ensureDirectory(projectOutputPath(directory,'logs'));ensureDirectory(projectOutputPath(directory,'logs/internal'));
      const path=projectOutputPath(directory,'logs/AstroHog-latest.log');
      betaArchivePreviousLog(directory,path);
      resourceState={geometry:{},workerCaps:{},integrationSerial:false};
      activeRunLogPath=path;betaCancelRequested=false;betaWarnedLogWrite=false;betaLastCheckpointAt=0;betaLastConsoleText='';
      betaRun={runId:runLogTimestamp()+'-'+String(Date.now()%1000000),version:SCRIPT_VERSION,state:'STARTING',startedAt:Date.now(),
         startedUtc:(new Date()).toISOString(),projectDirectory:directory,environment:betaEnvironment(directory),settings:{},
         currentOperation:null,nativeOperations:[],artifacts:{},cleanup:null,
         crashNote:'A hard application/OS crash can lose messages since the last persisted checkpoint. A .previous file is the prior complete checkpoint; .next may contain a newer complete write.'};
      betaSafeLogWrite(path,betaLogText('Console capture starting.'));
      if(typeof console.beginLog!=='function')throw new Error('PixInsight console capture is unavailable');
      console.beginLog();runLogCaptureActive=true;checkpointRunLog(true);
      if(betaRun.loggingError){runLogCaptureActive=false;try{console.endLog();}catch(e){}throw new Error('Cannot persist support log; check write permission/free space: '+path);}
      return path;
   }
   function betaCollectArtifacts() {
      if(!betaRun)return;
      const project=betaRun.projectDirectory;
      function collect(label,path){
         try{if(fileExists(path))betaRun.artifacts[label]=readJson(path);}catch(e){betaRun.artifacts[label]={readError:String(e),path:path};}
      }
      collect('project',''+project+'/astrohog-project.json');
      collect('summary',betaSummaryPath(activeRunLogPath));collect('mosaic',project+'/mosaic/mosaic-state.json');
      collect('finalAcquisitionReport',project+'/logs/AstroHog-final-report.json');
      collect('crop',project+'/mosaic/common-crop.json');collect('finalProducts',project+'/mosaic/final-products.json');
      const mosaic=betaRun.artifacts.mosaic;
      if(mosaic&&Array.isArray(mosaic.filters))mosaic.filters.forEach(function(f){if(f.coveragePath)collect('matching/'+f.filter,parentDirectory(f.coveragePath)+'/final-master.json');});
      const manifest=betaRun.artifacts.project;
      if(manifest&&Array.isArray(manifest.integrationPlan))manifest.integrationPlan.forEach(function(job){
         try{const rev=jobRevisionToken(job,manifest.processing.localNormalizationEnabled);collect('chunk/'+job.jobId,project+'/'+job.outputSubdirectory+'/revisions/'+rev+'/job-state.json');}catch(e){}
      });
   }
   function endRunLog() {
      if(!runLogCaptureActive||!activeRunLogPath)return;
      try {
         perfStop();
         betaCollectArtifacts();
         if(betaRun){betaRun.endedUtc=(new Date()).toISOString();if(!/^(COMPLETE|COMPLETE_WITH_WARNINGS|PLANNED|FAILED|CANCELED)$/.test(betaRun.state))betaRun.state='INTERRUPTED';}
         checkpointRunLog(true);
         const text=consoleLogTextString(true);
         if(text.indexOf('[Unable to read PixInsight console log:')!==0)betaLastConsoleText=text;
         betaSafeLogWrite(activeRunLogPath,betaLogText(betaLastConsoleText));
      }catch(e){console.warningln('<end><cbr>Final support log save failed; previous checkpoint retained: '+String(e));}
      finally{runLogCaptureActive=false;}
   }
   function betaSummaryPath(logPath) {return parentDirectory(logPath)+'/internal/'+(betaRun?betaRun.runId:'latest')+'.summary.json';}
   function betaSetState(state,error) {
      if(!betaRun)return;betaRun.state=state;if(error)betaRun.error=betaError(error);
      if(runLogCaptureActive)checkpointRunLog(true);else try{betaSafeLogWrite(activeRunLogPath,betaLogText(betaLastConsoleText));}catch(e){}
   }
   function betaOperation(stage,detail) {
      if(betaCancelRequested)throw new Error('User canceled: stop requested after current operation');
      const changed=!betaRun||!betaRun.currentOperation||betaRun.currentOperation.stage!==stage;
      if(betaRun)betaRun.currentOperation={stage:stage,detail:detail||'',startedUtc:changed?(new Date()).toISOString():betaRun.currentOperation.startedUtc};
      if(changed)perfMark(stage);
      checkpointRunLog(changed);
   }
   function betaNative(process,label,execute) {
      if(betaCancelRequested)throw new Error('User canceled: stop requested after current operation');
      const info={process:label,startedUtc:(new Date()).toISOString(),startedAt:Date.now(),
         settings:betaValue(function(){return betaProcessSettings(process);})};
      if(betaRun){betaRun.currentNativeOperation=info;betaRun.nativeOperations.push(info);}
      checkpointRunLog(true);
      try {const result=execute();info.status=result===false?'RETURNED_FALSE':'COMPLETE';
         if(label==='LocalNormalization'){
            info.outputData=betaValue(function(){return process.outputData;});
            if(Array.isArray(info.outputData)&&info.outputData.some(function(row){return Array.isArray(row)&&row.length>5&&row[5]===false;}))info.status='COMPLETE_WITH_TARGET_ERRORS';
         }
         return result;}
      catch(e){info.status='THREW';info.error=betaError(e);throw e;}
      finally {info.elapsedMilliseconds=Date.now()-info.startedAt;info.endedUtc=(new Date()).toISOString();checkpointRunLog(label!=="PixelMath"||info.status!=="COMPLETE"||info.elapsedMilliseconds>=1000);}
   }
   function betaHeader(path) {
      const format=new FileFormat(File.extractExtension(path),true,false),instance=new FileFormatInstance(format);
      try {
         const descriptions=instance.open(path,'verbosity 0');
         if(!descriptions||descriptions.length!==1)throw new Error('Expected one image: '+path);
         const d=descriptions[0];return {width:Number(d.width),height:Number(d.height),channels:Number(d.numberOfChannels),keywords:keywordMap(instance.keywords||[])};
      }finally{if(instance.isOpen)instance.close();}
   }
   // Acquisition ledger: saved metadata and small FITS headers only. Never decode
   // science images or rerun measurements just to produce a shareable report.
   function reportNumber(value) {
      return value!==null && value!==undefined && value!=='' && isFinite(Number(value)) ? Number(value) : null;
   }
   function reportStats(values) {
      const v=values.map(reportNumber).filter(function(n){return n!==null;});
      return {measuredFrames:v.length,missingFrames:values.length-v.length,
         mean:v.length?v.reduce(function(s,n){return s+n;},0)/v.length:null,
         minimum:v.length?Math.min.apply(null,v):null,maximum:v.length?Math.max.apply(null,v):null};
   }
   function reportUnique(values) {
      return Array.from(new Set(values.filter(function(v){return v!==null&&v!==undefined&&v!==''&&v!=='UNKNOWN';}))).sort();
   }
   function reportFrameKey(path) {return canonicalPath(path).toLowerCase();}
   function reportExposure(frames) {
      const values=frames.map(function(f){return reportNumber(f.exposureSeconds);});
      const valid=values.filter(function(n){return n!==null&&n>0;});
      const seconds=valid.reduce(function(s,n){return s+n;},0),groups={};
      valid.forEach(function(n){groups[String(n)]=(groups[String(n)]||0)+1;});
      return {frames:frames.length,knownExposureFrames:valid.length,unknownExposureFrames:frames.length-valid.length,
         knownExposureSeconds:seconds,knownExposureHours:seconds/3600,
         totalExposureSeconds:valid.length===frames.length?seconds:null,
         totalExposureHours:valid.length===frames.length?seconds/3600:null,
         exposures:Object.keys(groups).map(function(n){return {durationSeconds:Number(n),frames:groups[n],totalSeconds:Number(n)*groups[n]};})
            .sort(function(a,b){return a.durationSeconds-b.durationSeconds;})};
   }
   function reportAcquisitionMetadata(frames) {
      const dates=reportUnique(frames.map(function(f){return f.dateObs||'';}));
      return {objects:reportUnique(frames.map(function(f){return f.object;})),
         cameras:reportUnique(frames.map(function(f){return f.camera;})),
         gains:reportUnique(frames.map(function(f){return reportNumber(f.gain);})),
         offsets:reportUnique(frames.map(function(f){return reportNumber(f.offset);})),
         binning:reportUnique(frames.map(function(f){return f.binX&&f.binY?String(f.binX)+'x'+String(f.binY):null;})),
         sensorTemperatureC:reportStats(frames.map(function(f){return f.temperatureC;})),
         temperatureSourceNote:'Saved sensor-temperature metadata; older plans may include SET-TEMP fallback. Frame-weighted mean, not ambient temperature.',
         observationDateStrings:dates,
         dateNote:'DATE-OBS values as recorded; no local observing-night or timezone inference.'};
   }
   function reportIntegratedSources(job,result) {
      if(!result || result.status!=='COMPLETE' || !Array.isArray(result.registeredPaths))
         return {paths:[],complete:false,reason:'No completed integration result'};
      const lights=job.lightPaths||[],calibrated=result.calibratedPaths||[],failed={};
      const failures=result.registrationFailures||[];
      if(calibrated.length!==lights.length)
         return {paths:[],complete:false,reason:'Saved calibrated-to-source mapping is incomplete'};
      failures.forEach(function(f){if(f.inputPath)failed[reportFrameKey(f.inputPath)]=true;});
      const skipped=new Set((result.reviewSkipped||[]).map(reportFrameKey));
      const paths=lights.filter(function(p,i){return !skipped.has(reportFrameKey(p))&&!failed[reportFrameKey(calibrated[i])];});
      if(paths.length!==result.registeredPaths.length || new Set(paths.map(reportFrameKey)).size!==paths.length)
         return {paths:[],complete:false,reason:'Saved registration counts do not reconcile with original sources'};
      return {paths:paths,complete:true,reason:'Original light indices minus registration failures and Blink skips; count reconciled with registered inputs'};
   }
   function reportWCS(header) {
      const k=header.keywords;
      const ra=numberKeyword(k,['CRVAL1']),dec=numberKeyword(k,['CRVAL2']);
      const px=numberKeyword(k,['CRPIX1']),py=numberKeyword(k,['CRPIX2']);
      const a=numberKeyword(k,['CD1_1']),b=numberKeyword(k,['CD1_2']),c=numberKeyword(k,['CD2_1']),d=numberKeyword(k,['CD2_2']);
      const valid=[ra,dec,px,py,a,b,c,d].every(function(n){return n!==null&&isFinite(n);});
      const tan=cleanedToken(k.CTYPE1||'')==='RA---TAN'&&cleanedToken(k.CTYPE2||'')==='DEC--TAN';
      let center=null;
      if(valid&&tan){
         const r=Math.PI/180,dx=(header.width+1)/2-px,dy=(header.height+1)/2-py;
         const x=(a*dx+b*dy)*r,y=(c*dx+d*dy)*r,baseDec=dec*r;
         const q=Math.cos(baseDec)-y*Math.sin(baseDec);
         center={rightAscensionDeg:((ra+Math.atan2(x,q)/r)%360+360)%360,
            declinationDeg:Math.atan2(Math.sin(baseDec)+y*Math.cos(baseDec),Math.sqrt(q*q+x*x))/r};
      }
      const sx=valid?3600*Math.sqrt(a*a+c*c):null,sy=valid?3600*Math.sqrt(b*b+d*d):null;
      return {referenceSystem:cleanedToken(k.RADESYS||''),projection:[cleanedToken(k.CTYPE1||''),cleanedToken(k.CTYPE2||'')],
         referenceCoordinates:valid?{rightAscensionDeg:ra,declinationDeg:dec,fitsReferencePixelX:px,fitsReferencePixelY:py}:null,
         imageCenter:center,imageCenterMethod:center?'Inverse TAN WCS at geometric image center; linear CD model':null,
         referencePixelScaleArcsec:{x:sx,y:sy},approximateFieldDegrees:sx===null?null:{width:header.width*sx/3600,height:header.height*sy/3600},
         note:'CRVAL is the projection reference, not necessarily the image center. Field dimensions use reference-plane pixel scale and are approximate.'};
   }
   function reportPerformance(summary,currentRun) {
      const groups={};
      if(currentRun)(currentRun.nativeOperations||[]).forEach(function(op){
         const label=op.label||op.process||'UNLABELED';
         if(!groups[label])groups[label]={process:label,calls:0,elapsedMilliseconds:0,incompleteCalls:0};
         ++groups[label].calls;
         const elapsed=reportNumber(op.elapsedMilliseconds);
         if(elapsed!==null)groups[label].elapsedMilliseconds+=elapsed;else ++groups[label].incompleteCalls;
      });
      return {scope:currentRun?'Current invocation, including resumed work only':'Saved run summary; native-call details remain in support log',
         runId:currentRun?currentRun.runId:summary.runId||null,
         elapsedMilliseconds:currentRun?Date.now()-currentRun.startedAt:reportNumber(summary.totalRunElapsedMilliseconds),
         preprocessingElapsedMilliseconds:reportNumber(summary.elapsedMilliseconds),
         mosaicElapsedMilliseconds:reportNumber(summary.mosaicElapsedMilliseconds),
         chunks:summary.chunks||[],mosaicSteps:summary.mosaicSteps||[],
         resourceDecisions:currentRun?currentRun.resourceDecisions||[]:[],logCheckpointCost:currentRun?currentRun.logPerformance||null:null,
         nativeProcesses:Object.keys(groups).map(function(k){return groups[k];}).sort(function(a,b){return b.elapsedMilliseconds-a.elapsedMilliseconds;}),
         note:'Stage, chunk and native-call times overlap hierarchically; do not sum these categories. Reused outputs were produced by earlier invocations.'};
   }
   function buildFinalAcquisitionReport(manifest,result,project,summary,currentRun) {
      if(!result||result.status!=='COMPLETE')throw new Error('Final report requires a completed mosaic.');
      const framesByPath={},loaded=[],duplicates=[];
      (manifest.frames||[]).forEach(function(f){const key=reportFrameKey(f.path);if(framesByPath[key])duplicates.push(key);else{framesByPath[key]=f;loaded.push(f);}});
      const warnings=[],included={},excluded={},integrated={},unknown={},panels=[],claims=new Map();
      (manifest.integrationPlan||[]).forEach(function(job){
         const omitted=(result.omittedUnsolvedPanels||[]).concat(result.omittedPhotometryPanels||[]).find(function(p){return p.jobId===job.jobId;});
         if(omitted)warnings.push("Omitted "+job.jobId+": "+(omitted.reason||"catalog alignment failed"));
         const enabled=!omitted&&groupIsIncluded(manifest,job),r=job.processingResult;
         (job.lightPaths||[]).forEach(function(p){(enabled?included:excluded)[reportFrameKey(p)]=true;});
         if(!enabled)return;
         const mapping=reportIntegratedSources(job,r),sourceFrames=[];
         mapping.paths.forEach(function(p){const key=reportFrameKey(p),f=framesByPath[key];
            if(!f){unknown[key]=true;return;}
            claimExposure(claims,job,p);
            integrated[key]=f;sourceFrames.push(f);
         });
         if(!mapping.complete)(job.lightPaths||[]).forEach(function(p){unknown[reportFrameKey(p)]=true;});
         const calibrationCounts={};
         [['darkPaths','darks'],['flatPaths','flats'],['flatDarkPaths','flatDarks'],['biasPaths','bias']].forEach(function(pair){calibrationCounts[pair[1]]=new Set(((job.calibrationInputs||{})[pair[0]]||[]).map(reportFrameKey)).size;});
         const failures=r&&Array.isArray(r.registrationFailures)?r.registrationFailures:[];
         const panel={chunkId:job.jobId,filter:job.filter,nominalExposureSeconds:reportNumber(job.exposureSeconds),
            coordinateSeed:{rightAscensionDeg:reportNumber(job.centerRaDeg),declinationDeg:reportNumber(job.centerDecDeg),source:'Input-header grouping seed; not a verified panel-center plate solution'},
            plannedFrames:(job.lightPaths||[]).length,
            integratedFrames:r&&Array.isArray(r.registeredPaths)?r.registeredPaths.length:null,
            reviewSkippedFrames:r?(r.reviewSkipped||[]).length:0,registrationFailedFrames:failures.length,sourceAccountingComplete:mapping.complete&&sourceFrames.length===mapping.paths.length,
            sourceAccountingNote:mapping.reason,acquisition:reportExposure(sourceFrames),metadata:reportAcquisitionMetadata(sourceFrames),
            calibrationMode:r?r.calibrationMode:null,associatedCalibrationFrameCounts:calibrationCounts,
            localNormalizationApplied:r?(r.localNormalizationApplied===false||r.registeredPaths&&r.registeredPaths.length<3?false:
               Array.isArray(r.localNormalizationPaths)?r.localNormalizationApplied===true&&r.localNormalizationPaths.length===r.registeredPaths.length:null):null,
            integrationMethod:r?r.integrationMethod:null,
            warnings:r?(r.calibrationWarnings||[]).concat(r.integrationWarnings||[]):['No processing result']};
         if(!panel.sourceAccountingComplete)warnings.push('Incomplete source accounting: '+job.jobId);
         panels.push(panel);
      });
      const used=Object.keys(integrated).map(function(k){return integrated[k];}),byFilter={};
      used.forEach(function(f){if(!byFilter[f.filter])byFilter[f.filter]=[];byFilter[f.filter].push(f);});
      const acquisitions={};
      used.forEach(function(f){
         const duration=reportNumber(f.exposureSeconds),date=(f.dateObs||'').slice(0,10);
         const row={date:/^\d{4}-\d{2}-\d{2}$/.test(date)?date:null,filter:f.filter,durationSeconds:duration,
            gain:reportNumber(f.gain),offset:reportNumber(f.offset),binning:f.binX&&f.binY?String(f.binX)+'x'+String(f.binY):null,camera:f.camera||null};
         const key=JSON.stringify(row);if(!acquisitions[key])acquisitions[key]={fields:row,frames:[]};acquisitions[key].frames.push(f);
      });
      const products=(result.filters||[]).concat(result.colorMasters||[]).map(function(item){
         const header=betaHeader(item.masterPath);
         return {filter:item.filter,file:'masters/'+displayFileName(item.masterPath),width:header.width,height:header.height,channels:header.channels,astrometry:reportWCS(header)};
      });
      const photometry=(result.filters||[]).map(function(f){const w=f.weights||{},models=w.panels||[];
         return {filter:f.filter,panelWeights:models.map(function(m){return {chunkId:m.jobId,noise:m.noise,effectiveNoise:m.effectiveNoise,relativeWeight:m.weight,photometricScale:m.photometricScale};}),
            overlapMatches:(w.overlapEdges||[]).map(function(e){return {chunkA:models[e.i]?models[e.i].jobId:null,chunkB:models[e.j]?models[e.j].jobId:null,
               matchedStars:e.stars,spatialCells:e.cells,scatter:e.scatter,backgroundQuality:e.backgroundQuality};})};
      });
      const loadedTypes={LIGHT:0,DARK:0,FLAT:0,BIAS:0,DARK_FLAT:0,UNKNOWN:0};loaded.forEach(function(f){loadedTypes[f.frameType]=(loadedTypes[f.frameType]||0)+1;});
      if(duplicates.length)warnings.push('Duplicate source entries ignored in loaded-frame totals: '+duplicates.length);
      if(Object.keys(excluded).some(function(k){return included[k];}))warnings.push('Some exposures appear in both excluded and included groups; counted once where included.');
      if(Object.keys(unknown).length)warnings.push('Integration totals cover only source frames whose provenance was reconciled; unknown contributions are not guessed.');
      const integratedAcquisition=reportExposure(used);
      if(Object.keys(unknown).length){integratedAcquisition.totalExposureSeconds=null;integratedAcquisition.totalExposureHours=null;}
      return {schemaVersion:1,reportType:'ASTROHOG_FINAL_ACQUISITION_REPORT',status:'COMPLETE',
         generatedUtc:(new Date()).toISOString(),mosaicCompletedUtc:result.completedUtc||null,
         reportGenerator:{name:SCRIPT_NAME,version:SCRIPT_VERSION,release:SCRIPT_RELEASE,buildFingerprint:BETA_BUILD_FINGERPRINT},
         target:reportAcquisitionMetadata(used).objects,
         accounting:{loadedUniqueFramesByType:loadedTypes,loadedLights:loaded.filter(function(f){return f.frameType==='LIGHT';}).length,
            includedPlannedLights:Object.keys(included).length,userExcludedLights:Object.keys(excluded).filter(function(k){return !included[k];}).length,
            registeredFramesSubmittedToPanelIntegration:panels.reduce(function(s,p){return s+(p.integratedFrames||0);},0),
            reviewSkippedFrames:panels.reduce(function(n,p){return n+p.reviewSkippedFrames;},0),
            registrationFailedFrames:panels.reduce(function(s,p){return s+p.registrationFailedFrames;},0),
            unreconciledSourceFrames:Object.keys(unknown).length,sourceAccountingComplete:Object.keys(unknown).length===0,
            integratedAcquisition:integratedAcquisition,
            exposureNote:'Unique original lights submitted to completed panel integrations, before per-pixel rejection and final crop. Summed acquisition time across the mosaic is not exposure depth at every pixel. RGB/SHO/HOO reuse these exposures and are never added again.'},
         filters:Object.keys(byFilter).sort().map(function(filter){return {filter:filter,acquisition:reportExposure(byFilter[filter]),metadata:reportAcquisitionMetadata(byFilter[filter])};}),
         panels:panels,panelNote:'One row per filter/exposure/pointing chunk. P1 identifiers are local to their filter/exposure group, not global physical panel IDs.',
         acquisitionRows:Object.keys(acquisitions).sort().map(function(k){const group=acquisitions[k];return Object.assign({},group.fields,{number:group.frames.length,sensorTemperatureC:reportStats(group.frames.map(function(f){return f.temperatureC;}))});}),
         acquisitionRowNote:'Helper rows for entering acquisitions. Not an AstroBin upload file: physical filters require AstroBin equipment IDs, and required details must be reviewed.',
         products:products,crop:result.crop||null,photometry:photometry,
         omittedUnsolvedPanels:result.omittedUnsolvedPanels,omittedPhotometryPanels:result.omittedPhotometryPanels||[],omissionCoverage:result.omissionCoverage||[],
         totalUniqueStars:null,starCountNote:'Overlap matches are existing photometric fit samples, not a whole-image or unique star count. Matches may repeat across overlaps. No extra star-detection pass was run.',
         performance:reportPerformance(summary||{},currentRun),
         processing:{compatibilityVersion:PROCESSING_COMPATIBILITY_VERSION,mosaicRecipe:result.recipeVersion||null,
            localNormalizationEnabled:(manifest.processing||{}).localNormalizationEnabled,finishingOptions:result.finishingOptions||null,
            pixInsightVersionSavedInPlan:manifest.pixInsightVersion||null,
            environmentOfCurrentProcessingInvocation:currentRun?currentRun.environment:null},
         privacyNote:'No raw source filenames or absolute filesystem paths are included. Review target, observation dates, equipment and environment details before sharing.',
         warnings:warnings};
   }
   function writeFinalAcquisitionReport(manifest,result,project) {
      // Reuse the existing summary; opening a completed project can export this
      // even after intermediate cleanup or moving the raw source files.
      const current=runLogCaptureActive?betaRun:null;
      let summary=current&&current.summary?current.summary:{};
      const savedPath=(manifest.processing||{}).runReportPath;
      if(!current&&savedPath){try{if(fileExists(savedPath))summary=readJson(savedPath);}catch(e){console.warningln('<end><cbr>Saved timing summary unavailable: '+e);}}
      const report=buildFinalAcquisitionReport(manifest,result,project,summary,current);
      // Keep the sharing report path-free; full paths belong in the support log.
      function redact(value){
         if(typeof value==='string')return value.replace(/(?:\b[A-Za-z]:[\\/]|\\\\|(?:^|\s)\/)[^\r\n]*/g,' [path omitted]');
         if(Array.isArray(value))return value.map(redact);
         if(value&&typeof value==='object'){const out={};Object.keys(value).forEach(function(k){
            if(/path|directory|root/i.test(k))return;
            out[k]=redact(value[k]);
         });return out;}
         return value;
      }
      // Use an explicit projection for run timings rather than exposing diagnostic paths.
      report.performance.chunks=(summary.chunks||[]).map(function(c){return {chunkId:c.jobId,elapsedMilliseconds:c.elapsedMilliseconds,reusedCompletedMaster:c.reusedCompletedMaster,stages:c.stages||[]};});
      logDirectory(project);
      const path=projectOutputPath(project,'logs/AstroHog-final-report.json');
      betaSafeLogWrite(path,JSON.stringify(redact(report),null,2)+'\n');
      if(current)current.finalAcquisitionReport={path:path,warnings:report.warnings};
      console.noteln('<end><cbr>Final acquisition report: '+path);
      return path;
   }

   // Validate runtime symbols after the PixInsight preprocessor has resolved #includes.
   function verifyHost() {
      const v=[CoreApplication.versionMajor,CoreApplication.versionMinor,CoreApplication.versionRelease];
      if(v[0]<1 || (v[0]===1 && (v[1]<9 || (v[1]===9 && v[2]<4))))
         throw Error("AstroHog requires PixInsight 1.9.4 or later. Detected "+v.join(".")+".");
      const required={ImageCalibration:typeof ImageCalibration,ImageIntegration:typeof ImageIntegration,
         StarAlignment:typeof StarAlignment,PixelMath:typeof PixelMath,ImageReprojection:typeof ImageReprojection,
         AstrometricMetadata:typeof AstrometricMetadata,ImageSolver:typeof ImageSolver,
         MosaicByCoordinatesEngine:typeof MosaicByCoordinatesEngine,WebView:typeof WebView,Timer:typeof Timer,
         "console.beginLog":typeof console.beginLog,"File.move":typeof File.move};
      const missing=Object.keys(required).filter(k=>required[k]!=="function");
      if(missing.length)throw Error("Missing required PixInsight components: "+missing.join(", ")+
         ". Update the standard processes and scripts, restart PixInsight and try again.");
   }
   function checkPlanComponents(dialog,products) {
      verifyHost();
      if(dialog.cosmetic_CheckBox.checked)cosmeticProcess("","AH_",[]);
      if(dialog.localNormalization_CheckBox.checked&&typeof LocalNormalization!=="function")
         throw Error("Install LocalNormalization or turn it off in Advanced options.");
      if(products.colors.length&&typeof ChannelCombination!=="function")
         throw Error("This filter set needs ChannelCombination. Update the standard PixInsight processes.");
      if((dialog.gradientMono_CheckBox.checked||(products.colors.length&&dialog.gradientColor_CheckBox.checked))&&typeof GradientCorrection!=="function")
         throw Error("Install GradientCorrection or turn off automatic gradient correction in Advanced options.");
      return {CosmeticCorrection:typeof CosmeticCorrection,ImageCalibration:typeof ImageCalibration,ImageIntegration:typeof ImageIntegration,StarAlignment:typeof StarAlignment,
         LocalNormalization:typeof LocalNormalization,PixelMath:typeof PixelMath,ImageReprojection:typeof ImageReprojection,
         AstrometricMetadata:typeof AstrometricMetadata,ImageSolver:typeof ImageSolver,MosaicByCoordinatesEngine:typeof MosaicByCoordinatesEngine,
         ChannelCombination:typeof ChannelCombination,GradientCorrection:typeof GradientCorrection};
   }

   // Construct a new allowlisted summary. Never copy free text, dictionary keys,
   // original job identifiers, paths, headers, console lines or process source.
   function publicSupportReport(state) {
      function list(a){return Array.isArray(a)?a:[];}
      function num(x){return Number.isFinite(x)?x:null;}
      function fields(o,keys){
         const r={};keys.split(" ").forEach(k=>{r[k]=num((o||{})[k]);});return r;
      }
      function code(x,allowed){return allowed.split(" ").indexOf(x)>=0?x:"UNKNOWN";}
      function filter(x){return code(x,"HA OIII SII R G B RGB SHO HOO");}
      function mb(x){return Number.isFinite(x)&&x>=0?Math.round(x/1048576):null;}
      function fault(e){
         const s=String((e||{}).message||"");
         if(!s)return null;
         const classes=[
            [/memory|\bRAM\b|bad_alloc|allocat/i,"MEMORY"],
            [/abort|cancel|stop request/i,"CANCELED"],
            [/space|disk full/i,"DISK_SPACE"],
            [/missing input|not found|cannot open|unable to open|permission|I\/O error/i,"FILE_IO"],
            [/solve|astromet|catalog|\bWCS\b/i,"ASTROMETRY"],
            [/photometr|isolated|overlap/i,"OVERLAP"],
            [/StarAlignment|registration|registered|RANSAC/i,"REGISTRATION"],
            [/calibrat|bias|dark|flat/i,"CALIBRATION"],
            [/integrat|rejection/i,"INTEGRATION"],
            [/gradient/i,"GRADIENT"],[/crop|coverage|support mask/i,"COVERAGE"],
            [/channel|combin/i,"COMBINATION"],[/missing required|install|unavailable/i,"COMPONENT"],
            [/project|manifest/i,"PROJECT"]];
         const hit=classes.find(c=>c[0].test(s));
         return {category:hit?hit[1]:"OTHER",line:num(e.line)};
      }
      const env=state.environment||{},pi=env.pixInsight||{},ram=env.physicalMemory||{};
      const platform=String(pi.platform||"").toLowerCase();
      const version=String(state.version||"");
      const report={
         format:"AstroHog support summary 1",exporter:SCRIPT_VERSION,
         version:/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version)?version:"unknown",
         state:code(state.state,"STARTING PLANNING PLANNED CANCELED FAILED INTERRUPTED PREFLIGHT_COMPLETE REVIEW_UPDATED RUNNING PROCESSING INTEGRATING MOSAIC_RUNNING COMPLETE COMPLETE_WITH_WARNINGS"),
         elapsedMs:num(state.elapsedMilliseconds),error:fault(state.error),loggingError:fault(state.loggingError),
         host:fields(pi,"major minor release revision build processors"),
         timing:fields(state.monitorTiming,"elapsedMs mosaicMs reviewDialogMs"),
         settings:{},groups:[],operations:{},backgrounds:[],
         integration:fields(state.summary,"completedChunks reusedChunks registeredLights quarantinedLights reviewSkippedLights"),
         reviewCount:list(state.reviewQueue).length,openWarnings:list(state.openWarnings).length,
         deferredWindows:num(state.displayDeferred),gradientWarnings:list(state.finishingWarnings).length,
         outputs:list(state.verifiedOutputs).map(f=>Object.assign({filter:filter(f.filter)},fields(f,"width height channels bytes"))),
         cleanup:{state:code((state.cleanup||{}).state,"DISABLED PLANNING RUNNING COMPLETE COMPLETE_WITH_WARNINGS FAILED"),
                  removed:list((state.cleanup||{}).removed).length,failures:list((state.cleanup||{}).failures).length}
      };
      report.host.platform=/windows|win32/.test(platform)?"Windows":/darwin|mac|osx/.test(platform)?"macOS":/linux/.test(platform)?"Linux":"Unknown";
      report.host.ramMiB=mb(ram.totalBytes);report.host.startFreeMiB=mb(ram.availableBytes);
      report.host.lastFreeMiB=mb((state.lastSampledMemory||{}).availableBytes);
      report.host.startDiskFreeMiB=mb((env.projectDisk||{}).availableBytes);
      const settings=state.settings||{};
      "cosmeticCorrection tryFlagged proceedThroughBadImages performanceSampling autoBlink openUncropped autoOpen localNormalization cleanupAfterSuccess optimizeCropRotation gradientMono gradientColor generatePreviews continueUnsolved allowIsolatedPanels generateDiagnosticMaps".split(" ").forEach(k=>{
         if(typeof settings[k]==="boolean")report.settings[k]=settings[k];
      });
      report.settings.gradientDegree=num(settings.gradientDegree);
      const stage=String((state.currentOperation||{}).stage||"").split("/");
      report.stage=stage.map(t=>code(t,"PREFLIGHT CHUNK BLINK_REVIEW PRESTACK_QUALITY REGISTER REGISTER_WITH_QUARANTINE CALIBRATE INTEGRATE SOLVE CANVAS CHECK PROJECT PREVIEW MATCH WEIGHTS ACCUMULATE SAVE COMMON_SUPPORT AUTOCROP CROP_CHANNELS GRADIENT COMBINE_HOO COMBINE_SHO COMBINE_RGB FINALIZE VERIFY_OUTPUTS FINALIZE_PROJECT CLEANUP OPEN_OUTPUTS HA OIII SII R G B RGB SHO HOO")).filter(t=>t!=="UNKNOWN").join("/")||"UNKNOWN";
      list((state.preflight||{}).groups).forEach((g,i)=>{
         const c=g.calibrationInputs||{};
         report.groups.push({group:i+1,filter:filter(g.filter),lights:num(g.lightCount),seconds:num(g.exposureSeconds),
            biases:list(c.biasPaths).length,darks:list(c.darkPaths).length,flats:list(c.flatPaths).length,flatDarks:list(c.flatDarkPaths).length});
      });
      list(state.nativeOperations).forEach(op=>{
         const k=code(op.process,"ImageCalibration ImageIntegration StarAlignment LocalNormalization PixelMath ImageReprojection ChannelCombination GradientCorrection");
         const r=report.operations[k]||(report.operations[k]={calls:0,elapsedMs:0,errors:0,unfinished:0});
         r.calls++;r.elapsedMs+=num(op.elapsedMilliseconds)||0;
         if(!op.status)r.unfinished++;
         else if(op.status!=="COMPLETE"){r.errors++;r.lastIssue=fault(op.error)||code(op.status,"RETURNED_FALSE COMPLETE_WITH_TARGET_ERRORS THREW");}
         report.lastProcess=k;
      });
      list(state.panelBackgroundSummary).forEach(b=>{
         report.backgrounds.push({filter:filter(b.filter),reused:b.reused===true,medianRawEdgePct:num(b.medianRawEdgePct),
            panels:list(b.panels).map(p=>fields(p,"scale cells raw shift matched min max")),
            profiles:list(b.fieldProfiles).map(p=>fields(p,"rawEdgePct matchedEdgePct"))});
      });
      return report;
   }


   function reportFromCheckpoint(text){
      const t=String(text).replace(/\r\n/g,"\n"),start="\nBEGIN_ASTROHOG_STATE_JSON\n";
      const a=t.indexOf(start),b=t.indexOf("\nEND_ASTROHOG_STATE_JSON",a+start.length);
      if(a<0||b<0||!t.startsWith("ASTROHOG SINGLE-FILE SUPPORT LOG"))
         throw Error("No complete AstroHog checkpoint in the latest log. Keep the private log for diagnosis.");
      const state=JSON.parse(t.substring(a+start.length,b));
      if(!state||typeof state.version!=="string"||typeof state.state!=="string")
         throw Error("Not a supported AstroHog checkpoint.");
      return publicSupportReport(state);
   }
   function exportPublicReport(project){
      if(!project)throw Error("Choose a project folder first.");
      const path=projectOutputPath(project,"logs/AstroHog-latest.log");
      if(!fileExists(path))throw Error("This project has no latest log. Build a plan or run the pipeline first.");
      const report=reportFromCheckpoint(File.readTextFile(path));
      const target=projectOutputPath(project,"logs/AstroHog-support-"+runLogTimestamp()+"-"+Date.now()+".json");
      if(fileExists(target))throw Error("Report name already in use. Try again.");
      saveJson(target,report);
      return {path:target,state:report.state};
   }
   function showSupportReport(ui) {
      try{
         const result=exportPublicReport(ui.project_Edit.text.trim()||ui.currentProjectDirectory);
         const answer=new MessageBox("Support summary saved ("+result.state+").\n\n"+result.path+
            "\n\nIncludes settings, counts, timings and numeric diagnostics. Excludes file paths, FITS headers and the console. Review it before posting. Nothing was uploaded.\n\nShow in folder?",
            SCRIPT_NAME,StdIcon_Question,StdButton_Yes,StdButton_No);
         if(answer.execute()===StdButton_Yes)betaRevealLog(result.path,false);
      }catch(error){(new MessageBox(String(error),SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();}
   }


   function betaPreflight(dialog) {
      const manifest=dialog.currentManifest,project=dialog.currentProjectDirectory;
      if(betaRun){betaRun.settings=betaSettings(dialog);betaRun.inputPlan=JSON.parse(JSON.stringify(manifest));
         betaRun.migrationNotes=dialog.betaMigration_Label?dialog.betaMigration_Label.text:'';}
      validateSavedProject(manifest);const jobs=includedIntegrationJobs(manifest);
      checkScienceSources(manifest,jobs);
      betaOperation('PREFLIGHT','Validate inputs, components and selected filters');
      if(!jobs.length)throw new Error('Include at least one processing group.');
      const products=outputPlan(jobs.map(function(j){return j.filter;}));
      const processes=checkPlanComponents(dialog,products);
      const scale=Number(dialog.scale_Edit.text.trim());if(!isFinite(scale)||scale<0)throw new Error('Image scale must be 0 (automatic) or a positive arcsec/pixel value.');
      betaRun.settings=betaSettings(dialog);
      betaRun.excludedGroups=manifest.integrationPlan.filter(function(j){return !groupIsIncluded(manifest,j);});
      betaRun.preflight={components:processes,inputs:[],groups:jobs.map(function(j){return {jobId:j.jobId,filter:j.filter,exposureSeconds:j.exposureSeconds,lightCount:j.lightPaths.length,calibrationInputs:j.calibrationInputs,status:j.status};}),warnings:[]};
      betaRun.sourceLocations=Object.assign({},sourceFileLocations);
      const entries=frameMap(manifest.frames),seen={},sourcePaths=[];
      jobs.forEach(function(j){
         if((j.calibrationInputs.problems||[]).length)throw Error(j.jobId+": "+j.calibrationInputs.problems.join("; "));
         if(!isRunnableJobStatus(j.status))throw new Error('Chunk is not runnable: '+j.jobId+' ('+j.status+')');
         const paths=j.lightPaths.concat(j.calibrationInputs.darkPaths,j.calibrationInputs.flatPaths,j.calibrationInputs.flatDarkPaths,j.calibrationInputs.biasPaths);
         paths.forEach(function(p){const resolved=resolveInputPath(p),key=canonicalPath(resolved).toLowerCase();if(seen[key])return;seen[key]=true;sourcePaths.push({original:p,resolved:resolved,isLight:j.lightPaths.indexOf(p)>=0});});
      });
      sourcePaths.forEach(function(p,index){
         if(dialog.status_Label)dialog.status_Label.text='Preflight: checking input '+(index+1)+' / '+sourcePaths.length;
         if(!fileExists(p.resolved))throw new Error('Missing input: '+p.resolved);
         const header=betaHeader(p.resolved);
         if(!p.isLight&&(entries[canonicalPath(p.original).toLowerCase()]||{}).isMaster&&header.channels!==1)
            throw Error("Expected a monochrome calibration master: "+p.resolved);
         if(!(header.width>0&&header.height>0))throw new Error('Invalid dimensions: '+p.resolved);
         const bayer=String(header.keywords.BAYERPAT||'').replace(/['"\s]/g,'').toUpperCase();
         const frame=entries[canonicalPath(p.original).toLowerCase()];
         if(p.isLight){
            const actual=["NONE","MONO","MONOCHROME","N/A"].includes(bayer)?"":bayer;
            if(header.channels!==1||actual!==((frame&&(frame.headerPattern||frame.bayerPattern))||""))
               throw Error("Expected single-channel mono or supported raw Bayer lights. Rebuild the plan after rescanning: "+p.resolved);
            if(actual&&typeof Debayer==="undefined")throw Error("Install PixInsight Debayer to process Bayer lights.");
            if(actual&&frame.bayerOffsets.some(x=>x%2!==0))throw Error("Odd CFA offsets require a verified Bayer orientation: "+p.resolved);
         }
         if(frame&&((frame.width>0&&header.width!==frame.width)||(frame.height>0&&header.height!==frame.height)))throw new Error('Input dimensions changed since plan creation; rebuild plan: '+p.resolved);
         betaRun.preflight.inputs.push({path:p.original,resolvedPath:p.resolved,width:header.width,height:header.height,channels:header.channels,
            bytes:betaFileBytes(p.resolved),metadata:frame||'No stored metadata',header:header.keywords});
         if(index%20===0){checkpointRunLog(true);processEvents();}
      });
      jobs.forEach(function(j){
         const frames=j.lightPaths.map(function(p){return entries[canonicalPath(p).toLowerCase()];}).filter(Boolean);
         if(frames.some(f=>(f.bayerPattern||"")!==(j.cfaPattern||"")))throw Error("Bayer plan mismatch. Rebuild the plan.");
         if(frames.some(function(f){return f.width!==frames[0].width||f.height!==frames[0].height||f.binX!==frames[0].binX||f.binY!==frames[0].binY;}))throw new Error('Mixed geometry/binning inside chunk: '+j.jobId);
         if(!j.calibrationInputs.flatPaths.length)betaRun.preflight.warnings.push(j.jobId+': no matching flats; allowed');
         if(j.lightPaths.length<3)betaRun.preflight.warnings.push(j.jobId+': fewer than three lights; no statistical pixel rejection');
      });
      const disk=betaDisk(project),largest=betaRun.preflight.inputs.reduce(function(n,f){return Math.max(n,f.width*f.height*4);},0);
      betaRun.preflight.disk=disk;betaRun.preflight.minimumWorkingBytesLowerBound=largest*4;
      betaRun.preflight.diskEstimateNote='Lower bound only. Registered images, mosaics and PixInsight swap can require much more. Cleanup occurs after success.';
      if(disk&&typeof disk==='object'&&isFinite(disk.availableBytes)&&disk.availableBytes<largest*4)throw new Error('Available project disk space is below even the minimum four-image working lower bound. Free space before starting.');
      betaRun.preflight.warnings.forEach(function(w){console.warningln('<end><cbr>PREFLIGHT: '+w);});
      betaRun.preflight.status='COMPLETE';betaSetState('PREFLIGHT_COMPLETE');return betaRun.preflight;
   }
   function betaRevealLog(path,copy) {
      if(!path)return;
      if(copy){
         try{if(typeof Clipboard!=='undefined'&&typeof Clipboard.setText==='function'){Clipboard.setText(path);return;}
            if(typeof CoreApplication.setClipboardText==='function'){CoreApplication.setClipboardText(path);return;}
            if(typeof Runtime!=='undefined'&&typeof Runtime.setClipboard==='function'){Runtime.setClipboard(path);return;}}catch(e){}
         const box=new Dialog;box.windowTitle='Copy support log path';const edit=new Edit(box);edit.text=path;edit.minWidth=700;edit.selectAll();
         const close=new PushButton(box);close.text='Return to plan';close.onClick=function(){box.done(StdDialogCode_Ok);};box.sizer=new VerticalSizer;box.sizer.margin=10;box.sizer.add(edit);box.sizer.add(close);box.execute();return;
      }
      if(!fileExists(path)){(new MessageBox("File not found: "+path,SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();return;}
      const os=String(CoreApplication.platform).toLowerCase(),windows=/^[a-z]:|^[/][/]/i.test(path)||/windows|mswindows/.test(os);
      const program=windows?'explorer.exe':/darwin|mac|osx/.test(os)?'/usr/bin/open':'xdg-open';
      const args=windows?['/select,',path.split('/').join(String.fromCharCode(92))]:program==='/usr/bin/open'?['-R',path]:[parentDirectory(path)];
      try{
         if(typeof ExternalProcess!=='undefined'){
            if(typeof ExternalProcess.startDetached==='function'){
               const result=ExternalProcess.startDetached(program,args);if(result!==false&&result!==0)return;
            }else{
               const proc=new ExternalProcess;proc.start(program,args);
               if(proc.waitForStarted(3000)){betaRevealLog.process=proc;return;}
            }
         }
      }catch(e){console.warningln('File manager launch: '+e);}
      // Avoid adjacent slash tokens in a regular expression: some script loaders truncate the line.
      const folder=parentDirectory(path);
      const parts=folder.split('/').map(encodeURIComponent);
      const network=folder.charAt(0)==='/' && folder.charAt(1)==='/';
      if(folder.charAt(1)===':')parts[0]=folder.slice(0,2);
      const uriPath=parts.join('/');
      const localPath=folder.charAt(0)==='/'?uriPath:'/'+uriPath;
      const url='file:'+(network?uriPath:'/'+'/'+localPath);
      try{if(typeof System!=='undefined'&&typeof System.openUrl==='function'){System.openUrl(url);return;}
         if(typeof CoreApplication.openUrl==='function'){CoreApplication.openUrl(url);return;}
         if(typeof openBrowser==='function'){openBrowser(url);return;}}catch(e){}
      (new MessageBox("Could not open the file manager. File: "+path,SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();
   }

   function betaFileBytes(path) {return betaValue(function(){const info=new FileInfo(path);return typeof info.size==='number'?info.size:'unavailable';});}
   function betaRecordTemporary(path) {
      if(!betaRun||!path)return;
      const canonical=canonicalPath(path),root=betaRun.projectDirectory;
      if(canonical.toLowerCase().indexOf((root+'/calibration/working/').toLowerCase())!==0)return;
      if(!betaRun.ownedIntermediates){const registry=root+'/logs/internal/owned-working.json';betaRun.ownedIntermediates=fileExists(registry)?(readJson(registry).paths||[]):[];}
      if(betaRun.ownedIntermediates.indexOf(canonical)<0)betaRun.ownedIntermediates.push(canonical);
      saveJson(root+'/logs/internal/owned-working.json',{paths:betaRun.ownedIntermediates});
   }
   function betaVerifyFinalOutputs(result,project,manifest) {
      const files=(result.filters||[]).concat(result.colorMasters||[]);
      const required=outputPlan(includedIntegrationJobs(manifest).map(function(j){return j.filter;})).all;
      if(result.status!=='COMPLETE'||files.length!==required.length)throw new Error('Verification failed: expected '+required.join(', '));
      const checks=required.map(function(name){
         const matched=files.filter(function(f){return String(f.filter).toUpperCase()===name;});
         if(matched.length!==1)throw new Error('Cleanup refused: missing/duplicate final master '+name);
         const path=canonicalPath(matched[0].masterPath),expected=projectOutputPath(project,'masters/'+masterLightId(name)+'.fits');
         if(path!==expected||!fileExists(path))throw new Error('Cleanup refused: final master path mismatch '+path);
         const header=betaHeader(path),channels=['RGB','SHO','HOO'].indexOf(name)>=0?3:1;
         if(!result.crop||header.width!==result.crop.width||header.height!==result.crop.height||header.channels!==channels)throw new Error('Cleanup refused: output geometry/channel verification failed '+path);
         ['CTYPE1','CTYPE2','CRPIX1','CRPIX2','CRVAL1','CRVAL2','CD1_1','CD1_2','CD2_1','CD2_2'].forEach(function(key){
            if(header.keywords[key]===undefined)throw new Error('Cleanup refused: missing WCS '+key+' in '+path);
            if(key.indexOf('CTYPE')!==0 && !isFinite(Number(String(header.keywords[key]).replace(/'/g,''))))throw new Error('Cleanup refused: invalid WCS '+key+' in '+path);
         });
         return {filter:name,path:path,width:header.width,height:header.height,channels:header.channels,bytes:betaFileBytes(path)};
      });
      if(betaRun)betaRun.verifiedOutputs=checks;checkpointRunLog(true);return checks;
   }
   function betaCleanupEligible(manifest,result,project,owned) {
      const forbidden={},root=canonicalPath(project),candidates=[];
      (manifest.frames||[]).forEach(function(f){forbidden[canonicalPath(f.path).toLowerCase()]=true;forbidden[canonicalPath(resolveInputPath(f.path)).toLowerCase()]=true;});
      function add(path,category){
         const canonical=canonicalPath(path),key=canonical.toLowerCase();
         assertProjectOutputPath(root,canonical);
         if(forbidden[key])throw new Error('Cleanup refused: candidate is an original input '+canonical);
         if(!candidates.some(function(c){return c.path.toLowerCase()===key;}))candidates.push({path:canonical,category:category});
      }
      includedIntegrationJobs(manifest).forEach(function(job){
         job.lightPaths.concat(job.calibrationInputs.darkPaths,job.calibrationInputs.flatPaths,job.calibrationInputs.flatDarkPaths,job.calibrationInputs.biasPaths).forEach(function(p){forbidden[canonicalPath(p).toLowerCase()]=true;forbidden[canonicalPath(resolveInputPath(p)).toLowerCase()]=true;});
      });
      includedIntegrationJobs(manifest).forEach(function(job){
         const rev=jobRevisionToken(job,manifest.processing.localNormalizationEnabled),directory=projectOutputPath(root,job.outputSubdirectory+'/revisions/'+rev);
         const completed=completedJobResult(job,directory,rev,true);
         if(!completed)throw new Error('Cleanup refused: incomplete panel '+job.jobId);
         cleanupCandidates(job,completed,manifest,root).forEach(function(p){add(p,'panel working image');});
         (completed.preparationFiles||[]).forEach(function(p){
            const rel=canonicalPath(p).slice(root.length);
            if(!/^\/wbpp\/preparation\/[A-F0-9]{8}\/(?:(?:calibrated|cosmetic)\/[^/]+|OSC_[A-F0-9]{8}_\d+_[RGB])[.]xisf$/i.test(rel))
               throw Error("Unexpected preparation file: "+p);
            add(p,"session working image");
         });
         (completed.localNormalizationPaths||[]).forEach(function(p){
            const canonical=canonicalPath(p);
            if(canonicalPath(parentDirectory(canonical))!==directory+'/normalization'||!(/\.xnml$/i.test(canonical)))throw new Error('Cleanup refused: unexpected normalization path '+p);
            add(canonical,'local normalization data');
         });
      });
      (result.filters||[]).forEach(function(f){
         const coverage=f.coveragePath;
         if(!coverage)throw new Error('Cleanup refused: missing coverage provenance '+f.filter);
         assertProjectOutputPath(root,coverage);
         const markerPath=parentDirectory(coverage)+'/final-master.json',marker=readJson(markerPath);
         if(marker.recipeVersion!==finalRecipeForFilter(f.filter)||JSON.stringify(finalCanvasGeometry(marker.canvas))!==JSON.stringify(finalCanvasGeometry(result.canvas)))throw new Error('Cleanup refused: mosaic provenance mismatch '+f.filter);
         (marker.projectionPaths||[]).forEach(function(p){
            const canonical=canonicalPath(p),relative=canonical.substring(root.length+1);
            if(!/^mosaic\/reprojected_[A-F0-9]{8}\/[^/]+_[A-F0-9]{8}(?:_astrepair4|_grid51)?_canvas\.xisf$/.test(relative))throw new Error('Cleanup refused: unrecognized projected path '+p);
            [canonical,canonical+'.json',canonical+'.support.xisf',canonical+'.support.xisf.json'].forEach(function(q){add(q,'mosaic projection/support');});
         });
      });
      (owned||[]).forEach(function(p){
         const canonical=canonicalPath(p),relative=canonical.substring(root.length+1);
         if(!/^calibration\/working\/flats_[^/]+_[A-F0-9]{8}\/F[0-9]+_[^/]+_c\.xisf$/.test(relative))throw new Error('Cleanup refused: unrecognized calibration temporary '+p);
         add(canonical,'calibrated flat temporary');
      });
      return candidates;
   }
   function betaCleanupAfterSuccess(manifest,result,project) {
      const audit={state:'PLANNING',startedUtc:(new Date()).toISOString(),candidates:[],removed:[],failures:[],bytesRecoveredKnown:0,removedWithUnknownSize:0,
         retained:'Original inputs; calibration masters; integrated panels; uncropped and final masters; coverage/weight maps; rejection diagnostics; resume state and logs'};
      if(betaRun)betaRun.cleanup=audit;
      try {
         let owned=[];const registry=project+'/logs/internal/owned-working.json';
         if(fileExists(registry))owned=readJson(registry).paths||[];
         audit.candidates=betaCleanupEligible(manifest,result,project,owned).filter(function(c){return fileExists(c.path);});
         // Plan is fully validated and persisted before the first deletion.
         audit.state='RUNNING';saveJson(project+'/logs/internal/cleanup-latest.json',audit);checkpointRunLog(true);
         audit.candidates.forEach(function(candidate,index){
            try {
               const bytes=betaFileBytes(candidate.path);File.remove(candidate.path);
               if(fileExists(candidate.path))throw new Error('File remains after removal');
               audit.removed.push({path:candidate.path,category:candidate.category,bytes:bytes});
               if(typeof bytes==='number')audit.bytesRecoveredKnown+=bytes;else ++audit.removedWithUnknownSize;
            }catch(e){audit.failures.push({path:candidate.path,error:betaError(e)});}
            if(index%20===0){saveJson(project+'/logs/internal/cleanup-latest.json',audit);checkpointRunLog(true);processEvents();}
         });
         audit.state=audit.failures.length?'COMPLETE_WITH_WARNINGS':'COMPLETE';
      }catch(e){audit.state='RETAINED_WITH_WARNING';audit.failures.push({error:betaError(e)});}
      audit.completedUtc=(new Date()).toISOString();
      try{saveJson(project+'/logs/internal/cleanup-latest.json',audit);}catch(e){audit.failures.push({error:betaError(e)});audit.state='COMPLETE_WITH_WARNINGS';}
      console.noteln('<end><cbr>END-OF-RUN CLEANUP: '+audit.state+'; removed '+audit.removed.length+' recorded files; recovered known bytes '+audit.bytesRecoveredKnown+'; unknown-size removals '+audit.removedWithUnknownSize+'; failures '+audit.failures.length);
      checkpointRunLog(true);return audit;
   }

   function writeRunBanner() {
      // warningln renders the wordmark in PixInsight's theme-aware warning/accent color.
      // Keep this artwork free of backslash characters for PJSR/V8 parser safety.
      console.warningln("<end><cbr><br> ###    ####  #####  ####    ###   #   #   ###    ### ");
      console.warningln("#   #  #        #    #   #  #   #  #   #  #   #  #    ");
      console.warningln("#####   ###     #    ####   #   #  #####  #   #  # ###");
      console.warningln("#   #      #    #    #  #   #   #  #   #  #   #  #   #");
      console.warningln("#   #  ####     #    #   #   ###   #   #   ###    ### ");
      console.noteln("<end><cbr><b>ASTROHOG " + SCRIPT_VERSION + "</b>");
      console.writeln("<end><cbr>Run started UTC: " + (new Date()).toISOString());
      console.noteln("<end><cbr>========================================");
   }

   function windowIds() {
      let ids = {};
      const windows = ImageWindow.windows;
      for (let i = 0; i < windows.length; ++i)
         ids[windows[i].mainView.id] = true;
      return ids;
   }

   function newWindows(previousIds) {
      let result = [];
      const windows = ImageWindow.windows;
      for (let i = 0; i < windows.length; ++i)
         if (previousIds[windows[i].mainView.id] === undefined)
            result.push(windows[i]);
      return result;
   }

   function saveIntegrationWindows(previousIds, outputPath, diagnosticsDirectory, integrationImageId) {
      const created = newWindows(previousIds);
      if (created.length === 0)
         throw new Error("ImageIntegration completed without creating an output window.");
      try {
         let integrated = null;
         // ImageWindow.windowById() can return another JS wrapper for the
         // same native window. Match stable view IDs among OUR new windows.
         for (let identifyIndex = 0; identifyIndex < created.length; ++identifyIndex)
            if (created[identifyIndex].mainView.id === integrationImageId)
               integrated = created[identifyIndex];
         for (let fallbackIndex = 0; integrated === null && fallbackIndex < created.length; ++fallbackIndex) {
            const candidateId = created[fallbackIndex].mainView.id.toLowerCase();
            if (candidateId.indexOf("rejection") < 0 && candidateId.indexOf("slope") < 0)
               integrated = created[fallbackIndex];
         }
         if (integrated === null)
            throw new Error("Cannot identify the integrated image among the new output windows.");
         ensureDirectory(parentDirectory(outputPath));
         if (!integrated.saveAs(outputPath, false, false, false, false))
            throw new Error("Unable to save integrated image: " + outputPath);
         const integratedId = integrated.mainView.id;
         for (let diagnosticIndex = 0; diagnosticIndex < created.length; ++diagnosticIndex) {
            const diagnosticWindow = created[diagnosticIndex];
            if (diagnosticWindow.mainView.id !== integratedId) {
               ensureDirectory(diagnosticsDirectory);
               const diagnosticPath = canonicalPath(diagnosticsDirectory) + "/" +
                  safeKey(diagnosticWindow.mainView.id) + ".xisf";
               if (!diagnosticWindow.saveAs(diagnosticPath, false, false, false, false))
                  throw new Error("Unable to save integration diagnostic: " + diagnosticPath);
            }
         }
      } finally {
         for (let closeIndex = 0; closeIndex < created.length; ++closeIndex)
            if (!created[closeIndex].isNull)
               created[closeIndex].forceClose();
      }
      if (!fileExists(outputPath))
         throw new Error("Expected integration output was not written: " + outputPath);
      return canonicalPath(outputPath);
   }

   function rejectionAlgorithmForCount(count) {
      if (count >= 8)
         return processEnum(ImageIntegration,"WinsorizedSigmaClip");
      if (count >= 3)
         return processEnum(ImageIntegration,"PercentileClip");
      return processEnum(ImageIntegration,"NoRejection");
   }

   function smallStackMethod(count) {
      if (count === 1)
         return "SINGLE_FRAME_PROMOTION";
      if (count === 2)
         return "TWO_FRAME_EQUAL_AVERAGE";
      return "IMAGE_INTEGRATION";
   }

   function integrateSmallStack(inputPaths, outputPath, diagnosticsDirectory) {
      if (inputPaths.length === 2) {
         // Image arithmetic methods such as Image.mul() are not available in
         // current PixInsight PJSR builds. Feed each frame twice to an
         // unnormalized, no-rejection average instead: (A+B+A+B)/4.
         console.warningln("<end><cbr>Only two registered frames are available; creating an equal-weight average without pixel rejection.");
         return runImageIntegration(
            [inputPaths[0], inputPaths[1], inputPaths[0], inputPaths[1]],
            outputPath, diagnosticsDirectory,
            processEnum(ImageIntegration,"NoNormalization"),
            processEnum(ImageIntegration,"DontCare"),
            null, false, false);
      }
      resourceGuardAllocation("Single-frame promotion",resourceGeometry(inputPaths).imageBytes*2+256*1024*1024);
      let openedWindows = [];
      let sourceWindows = [];
      let outputWindow = null;
      try {
         for (let pathIndex = 0; pathIndex < inputPaths.length; ++pathIndex) {
            const windows = ImageWindow.open(resolveInputPath(inputPaths[pathIndex]));
            if (windows.length === 0)
               throw new Error("Unable to open registered frame: " + inputPaths[pathIndex]);
            for (let windowIndex = 0; windowIndex < windows.length; ++windowIndex)
               openedWindows.push(windows[windowIndex]);
            sourceWindows.push(windows[0]);
         }

         ensureDirectory(parentDirectory(outputPath));
         if (sourceWindows.length === 1) {
            console.warningln("<end><cbr>Only one registered frame is available; promoting it to a panel master without pixel rejection.");
            sourceWindows[0].saveAs(outputPath, false, false, false, false);
         } else {
            throw new Error("Internal error: two-frame integration should use the ImageIntegration fallback.");
         }
      } finally {
         if (outputWindow !== null && !outputWindow.isNull)
            outputWindow.forceClose();
         for (let closeIndex = 0; closeIndex < openedWindows.length; ++closeIndex)
            if (!openedWindows[closeIndex].isNull)
               openedWindows[closeIndex].forceClose();
      }
      if (!fileExists(outputPath))
         throw new Error("Expected small-stack output was not written: " + outputPath);
      return canonicalPath(outputPath);
   }

   function configureImageIntegrationExecution(process) {
      // Applied immediately before execution using current memory, geometry and
      // file count; this compatibility helper no longer fixes RAM at 50%.
      return process;
   }

   function runImageIntegration(inputPaths, outputPath, diagnosticsDirectory,
                                normalization, weightMode, localNormalizationPaths,
                                generateRejectionMaps, evaluateNoise) {
      const before = windowIds();
      const process = new ImageIntegration;
      process.images = inputPaths.map(function (path, index) {
         const localData = localNormalizationPaths && localNormalizationPaths.length > index ? localNormalizationPaths[index] : "";
         return [true, resolveInputPath(path), "", localData];
      });
      const useLocalNormalization = localNormalizationPaths && localNormalizationPaths.length === inputPaths.length;
      process.combination = processEnum(ImageIntegration,"Average");
      process.normalization = useLocalNormalization ? processEnum(ImageIntegration,"LocalNormalization") : normalization;
      process.weightMode = weightMode;
      // Small-stack fallbacks deliberately duplicate the two source paths so
      // ImageIntegration can produce an exact equal average.  Disable pixel
      // rejection for those calls; otherwise a four-entry duplicated stack
      // could reject one of the repeated samples and bias the result.
      process.rejection = generateRejectionMaps ?
         rejectionAlgorithmForCount(inputPaths.length) : processEnum(ImageIntegration,"NoRejection");
      process.rejectionNormalization = useLocalNormalization ?
         processEnum(ImageIntegration,"LocalRejectionNormalization") : processEnum(ImageIntegration,"Scale");
      process.generateIntegratedImage = true;
      process.generateRejectionMaps = generateRejectionMaps;
      process.generateDrizzleData = false;
      process.closePreviousImages = false;
      process.evaluateNoise = evaluateNoise;
      configureImageIntegrationExecution(process);
      if (!executeManagedIntegration(process,inputPaths))
         throw new Error("ImageIntegration was canceled or failed for " + outputPath);
      const rejectionStats={inputs:inputPaths.length,algorithm:!generateRejectionMaps?"none":inputPaths.length>=8?"Winsorized sigma":"percentile"};
      ["clipLow","clipHigh","sigmaLow","sigmaHigh","percentileLow","percentileHigh","totalPixels","totalRejectedLow","totalRejectedHigh","rejectedLow","rejectedHigh"].forEach(k=>{
         if(k in process)try{const v=process[k];if(typeof v==="number"||typeof v==="boolean"||(Array.isArray(v)&&v.length<=3))rejectionStats[k]=v;}catch(e){}
      });
      console.noteln("Integration rejection: "+JSON.stringify(rejectionStats));
      return saveIntegrationWindows(before, outputPath, diagnosticsDirectory, process.integrationImageId);
   }

   function integrateImages(inputPaths, outputPath, diagnosticsDirectory, normalization, weightMode, localNormalizationPaths) {
      if (inputPaths.length === 0)
         throw new Error("Cannot integrate an empty image list.");
      if (fileExists(outputPath)) {
         console.noteln("<end><cbr>Reusing integration: " + outputPath);
         return canonicalPath(outputPath);
      }
      if (inputPaths.length < 3)
         return integrateSmallStack(inputPaths, outputPath, diagnosticsDirectory);
      return runImageIntegration(
         inputPaths, outputPath, diagnosticsDirectory, normalization, weightMode,
         localNormalizationPaths, true, true);
   }

   function integratePreliminaryMaster(inputPaths, outputPath, diagnosticsDirectory) {
      if (inputPaths.length === 0)
         throw new Error("Cannot build a preliminary master from an empty image list.");
      if (fileExists(outputPath)) {
         console.noteln("<end><cbr>Reusing preliminary master: " + outputPath);
         return canonicalPath(outputPath);
      }

      // Retain v0.6.9's fast preliminary-reference settings. Rejection is an
      // image-processing choice, not just a diagnostic: this reference can
      // affect LocalNormalization and needs real-image quality validation.
      console.noteln("<end><cbr>Building fast preliminary master without rejection diagnostics");
      return runImageIntegration(
         inputPaths, outputPath, diagnosticsDirectory,
         processEnum(ImageIntegration,"AdditiveWithScaling"),
         processEnum(ImageIntegration,"DontCare"),
         null, false, false);
   }

   function calibrateOne(inputPath, outputDirectory, prefix, masterBiasPath, masterDarkPath, masterFlatPath, flatOnly) {
      ensureDirectory(outputDirectory);
      const outputPath = outputPathForInput(inputPath, outputDirectory, prefix, "_c", ".xisf");
      if (fileExists(outputPath)) {
         console.noteln("<end><cbr>Reusing calibrated frame: " + outputPath);
         betaRecordTemporary(outputPath);
         return outputPath;
      }
      const process = new ImageCalibration;
      process.targetFrames = [[true, resolveInputPath(inputPath)]];
      process.masterBiasEnabled = masterBiasPath.length > 0;
      process.masterBiasPath = masterBiasPath;
      process.masterDarkEnabled = masterDarkPath.length > 0;
      process.masterDarkPath = masterDarkPath;
      process.masterFlatEnabled = masterFlatPath.length > 0;
      process.masterFlatPath = masterFlatPath;
      process.calibrateBias=false;process.calibrateDark=false;process.calibrateFlat=false;
      process.optimizeDarks = false;
      process.evaluateNoise = !flatOnly;
      if(flatOnly && 'evaluateSignal' in process)process.evaluateSignal=false;
      process.outputDirectory = canonicalPath(outputDirectory);
      process.outputExtension = ".xisf";
      process.outputPrefix = prefix;
      process.outputPostfix = "_c";
      process.outputSampleFormat = processEnum(ImageCalibration,"f32");
      process.overwriteExistingFiles = false;
      process.onError = processEnum(ImageCalibration,"Abort");
      process.noGUIMessages = true;
      if (!executeManagedFileBatch(process,"ImageCalibration","targetFrames"))
         throw new Error("ImageCalibration was canceled or failed for " + inputPath);
      if (!fileExists(outputPath))
         throw new Error("Expected calibrated output was not written: " + outputPath);
      betaRecordTemporary(outputPath);
         return outputPath;
   }

   function samePath(leftPath, rightPath) {
      return canonicalPath(leftPath).toLowerCase() === canonicalPath(rightPath).toLowerCase();
   }

   const CC_SIGMA=4.0, CC_RECIPE="NATIVE_HOT_ONLY_V1_"+CC_SIGMA;
   function cosmeticProcess(dir,prefix,inputs,cfa){
      if(typeof CosmeticCorrection!=="function")
         throw Error("CosmeticCorrection is unavailable. Install the PixInsight process or turn off hot pixel correction in Advanced.");
      const p=new CosmeticCorrection;
      function set(names,value,optional){
         for(const key of names.split(" "))if(key in p){
            p[key]=value;
            if((typeof value==="boolean"||typeof value==="number")&&p[key]!==value)
               throw Error("CosmeticCorrection did not accept "+key+"="+value);
            return;
         }
         if(!optional)throw Error("Unsupported CosmeticCorrection parameter: "+names+". Turn off hot pixel correction in Advanced to run without it. Process: "+betaProcessSettings(p));
      }
      set("useMasterDark",false);
      set("useDefectList",false,true);
      set("cfa isCFA",!!cfa,!cfa);
      set("amount",1,true);
      set("useAutoDetect",true);
      set("hotAutoCheck autoDetectHot hotAutoEnabled",true);
      set("hotAutoValue hotAutoSigma autoDetectHotSigma",CC_SIGMA);
      set("coldAutoCheck autoDetectCold coldAutoEnabled",false);
      set("overwrite overwriteExistingFiles",false,true);
      set("outputDir outputDirectory",dir);
      set("outputExtension",".xisf");
      set("prefix outputPrefix",prefix);
      set("postfix outputPostfix","_cc");
      set("noGUIMessages",true,true);
      if(inputs.length)set("targetFrames targetFiles",inputs.map(path=>[true,path]));
      return p;
   }

   // Publish each verified output by rename. Only published names can resume.
   function correctHotPixels(paths,dir,progress,cfa){
      ensureDirectory(dir);
      const kind="CosmeticCorrection",geometry=resourceGeometry(paths),queue=[],outputs=[];
      let reused=0,failures=0;
      function verify(path,row){
         const h=betaHeader(path);
         if(h.width!==row.width||h.height!==row.height||h.channels!==1||!(h.width>0&&h.height>0))
            throw Error("Invalid corrected light geometry: "+path);
      }
      paths.forEach(function(path,i){
         const src=resolveInputPath(path),h=betaHeader(src);
         const out=canonicalPath(dir)+"/CC_"+(i+1)+"_"+stableHashText(path)+"_cc.xisf";
         const row={src:src,out:out,width:h.width,height:h.height};
         outputs.push(out);
         if(fileExists(out)){verify(out,row);++reused;}else queue.push(row);
      });
      console.noteln(kind+": hot only, "+CC_SIGMA+" sigma; "+reused+" reused; "+queue.length+" pending.");
      while(queue.length){
         processEvents();
         const plan=readyPlan(()=>resourcePlan(kind,geometry,queue.length,null,failures>0),true);
         const rows=[],seen=new Set();
         for(const r of queue){
            const base=fileBaseName(r.src).toLowerCase();
            if(seen.has(base)||rows.length>=Math.min(4,plan.workers))break;
            seen.add(base);rows.push(r);
         }
         if(progress)progress(paths.length-queue.length,paths.length,"Hot pixels: "+CC_SIGMA+" sigma, "+rows.length+" light(s)");
         const prefix="tmp"+Date.now()+"_";
         rows.forEach(r=>{
            r.temp=outputPathForInput(r.src,dir,prefix,"_cc",".xisf");
            if(fileExists(r.temp)||samePath(r.src,r.temp))throw Error("CosmeticCorrection output conflict: "+r.temp);
         });
         const proc=cosmeticProcess(canonicalPath(dir),prefix,rows.map(r=>r.src),cfa);
         const start=resourceConsole().length;
         let error=null,ok=false;
         try{
            try{ok=betaNative(proc,kind,()=>proc.executeGlobal());}catch(e){error=e;}
            const log=resourceConsole().slice(start);
            resourceCheckNativeCancel(error,log);
            if(error||!ok){
               if(resourceIsOOM(error,log)){
                  if(++failures>2)throw resourceAllocationError(kind,error);
                  resourceState.workerCaps[kind]=1;resourceRest(1500);continue;
               }
               throw error||Error("CosmeticCorrection failed. See native console in the run log.");
            }
            rows.forEach(r=>{
               if(!fileExists(r.temp))throw Error("Missing CosmeticCorrection output: "+r.temp);
               verify(r.temp,r);
            });
            rows.forEach(r=>{
               if(fileExists(r.out))throw Error("Refusing to replace "+r.out);
               File.move(r.temp,r.out);
               if(!fileExists(r.out))throw Error("Could not save corrected light: "+r.out);
            });
            queue.splice(0,rows.length);failures=0;
         }finally{
            rows.forEach(r=>{if(fileExists(r.temp))File.remove(r.temp);});
         }
      }
      if(progress)progress(paths.length,paths.length,"Complete");
      return outputs;
   }


   function calibrateLightBatch(paths, directory, calibration, progress, flatOnly) {
      if (hasDuplicateBaseNames(paths)) {
         console.warningln("<end><cbr>Duplicate light basenames: using collision-safe individual calibration.");
         return paths.map(function(path,index) {
            if(progress)progress(index,paths.length,displayFileName(path));
            return calibrateOne(path,directory,"L"+String(index+1)+"_",
               calibration.masterDarkPath.length===0?calibration.masterBiasPath:"",
               calibration.masterDarkPath,calibration.masterFlatPath,flatOnly);
         });
      }
      ensureDirectory(directory);
      const outputs=[],pending=[];
      paths.forEach(function(path,index){
         // Reuse individually calibrated files from an interrupted older run.
         const legacy=outputPathForInput(path,directory,"L"+String(index+1)+"_","_c",".xisf");
         const batch=outputPathForInput(path,directory,"C_","_c",".xisf");
         outputs.push(fileExists(legacy)?legacy:batch);
         if(!fileExists(outputs[index]))pending.push([true,resolveInputPath(path)]);
      });
      if(pending.length){
         if(progress)progress(paths.length-pending.length,paths.length,"Batch ImageCalibration: "+pending.length+" lights; masters loaded once");
         const process=new ImageCalibration;
         if(calibration.cfaPattern&&"enableCFA" in process)process.enableCFA=true;
         process.targetFrames=pending;
         process.masterBiasEnabled=calibration.masterDarkPath.length===0 && calibration.masterBiasPath.length>0;
         process.masterBiasPath=process.masterBiasEnabled?calibration.masterBiasPath:"";
         process.masterDarkEnabled=calibration.masterDarkPath.length>0;process.masterDarkPath=calibration.masterDarkPath;
         process.masterFlatEnabled=calibration.masterFlatPath.length>0;process.masterFlatPath=calibration.masterFlatPath;
         process.calibrateBias=false;process.calibrateDark=false;process.calibrateFlat=false;
         process.optimizeDarks=false;
         process.evaluateNoise=!flatOnly;
         if(flatOnly && 'evaluateSignal' in process)process.evaluateSignal=false;
         process.outputDirectory=canonicalPath(directory);process.outputExtension=".xisf";
         process.outputPrefix="C_";process.outputPostfix="_c";
         process.outputSampleFormat=processEnum(ImageCalibration,"f32");
         process.overwriteExistingFiles=false;process.onError=processEnum(ImageCalibration,"Abort");process.noGUIMessages=true;
         if(!executeManagedFileBatch(process,"ImageCalibration","targetFrames"))throw new Error("Batch light calibration failed; completed files were kept for resume.");
      }
      outputs.forEach(function(path){if(!fileExists(path))throw new Error("Expected batch calibration output is missing: "+path);});
      if(progress)progress(paths.length,paths.length,"Batch calibration complete");
      return outputs;
   }

   function calibrateFlatGroups(paths,dir,metadata,bias,flatDarks,progress){
      ensureDirectory(dir);
      const groups=new Map(),out=[];
      paths.forEach(function(p,i){
         const final=outputPathForInput(p,dir,"F"+(i+1)+"_","_c",".xisf");out.push(final);
         if(fileExists(final)){betaRecordTemporary(final);return;}
         const dark=flatDarks[exposureKey(metadata[p.toLowerCase()].exposureSeconds)]||"";
         if(!groups.has(dark))groups.set(dark,[]);
         groups.get(dark).push({p:p,i:i});
      });
      groups.forEach(function(rows,dark){
         const src=rows.map(r=>r.p),cal={masterDarkPath:dark,masterBiasPath:dark?"":bias,masterFlatPath:""};
         if(hasDuplicateBaseNames(paths)||src.some(p=>fileBaseName(p)!==fileBaseName(resolveInputPath(p)))){
            rows.forEach(r=>calibrateOne(r.p,dir,"F"+(r.i+1)+"_",cal.masterBiasPath,dark,"",true));
            return;
         }
         const stage=dir+"/batch_"+(dark?fileBaseName(dark):"bias");
         const batch=calibrateLightBatch(src,stage,cal,progress,true);
         rows.forEach(function(r,k){File.move(batch[k],out[r.i]);betaRecordTemporary(out[r.i]);});
      });
      return out;
   }

   function copyImageToOutput(inputPath, outputPath) {
      resourceGuardAllocation("copyImageToOutput",resourceGeometry([inputPath]).imageBytes*2+256*1024*1024);
      let windows = [];
      try {
         windows = ImageWindow.open(resolveInputPath(inputPath));
         if (!windows || windows.length === 0)
            throw new Error("Unable to open image for deterministic copy: " + inputPath);
         ensureDirectory(parentDirectory(outputPath));
         windows[0].saveAs(outputPath, false, false, false, false);
      } finally {
         for (let windowIndex = 0; windowIndex < windows.length; ++windowIndex)
            if (!windows[windowIndex].isNull)
               windows[windowIndex].forceClose();
      }
      if (!fileExists(outputPath))
         throw new Error("Expected copied image was not written: " + outputPath);
      return canonicalPath(outputPath);
   }

   function registerOne(inputPath, referencePath, outputDirectory, prefix, triangles, viaFits) {
      ensureDirectory(outputDirectory);
      const outputPath = outputPathForInput(inputPath, outputDirectory, prefix, "_r", viaFits?".fits":".xisf");
      if (fileExists(outputPath)) {
         console.noteln("<end><cbr>Reusing registered frame: " + outputPath);
         return outputPath;
      }
      if (samePath(inputPath, referencePath)) {
         console.noteln("<end><cbr>Registration reference detected; copying it directly to the registered set: " + inputPath);
         return copyImageToOutput(inputPath, outputPath);
      }
      const process = new StarAlignment;
      process.referenceImage = resolveInputPath(referencePath);
      process.referenceIsFile = true;
      process.targets = [[true, true, resolveInputPath(inputPath)]];
      process.mode = processEnum(StarAlignment,"RegisterMatch");
      process.writeKeywords = true;
      process.generateMasks = false;
      process.generateDrizzleData = false;
      process.outputDirectory = canonicalPath(outputDirectory);
      process.outputExtension = viaFits?".fits":".xisf";
      process.outputPrefix = prefix;
      process.outputPostfix = "_r";
      process.outputSampleFormat = processEnum(StarAlignment,"f32");
      process.hotPixelFilterRadius = 1;
      if(triangles){process.useTriangles=true;process.ransacMaxIterations=4000;}
      process.overwriteExistingFiles = false;
      process.onError = processEnum(StarAlignment,"Abort");
      process.useFileThreads = !viaFits;
      process.fileThreadOverload = 1.0;
      process.noGUIMessages = true;
      if (!executeManagedFileBatch(process,"StarAlignment","targets"))
         throw new Error(
            "StarAlignment was canceled or failed for " + inputPath +
            " using reference " + referencePath +
            ". Review the PixInsight Process Console immediately above this message for the module's star-detection or geometry diagnostics.");
      if (!fileExists(outputPath))
         throw new Error("Expected registered output was not written: " + outputPath);
      return outputPath;
   }

   function hasDuplicateBaseNames(paths) {
      let names = {};
      for (let pathIndex = 0; pathIndex < paths.length; ++pathIndex) {
         const key = fileBaseName(paths[pathIndex]).toLowerCase();
         if (names[key] !== undefined)
            return true;
         names[key] = true;
      }
      return false;
   }

   function configureStarAlignment(process, referencePath, outputDirectory, outputPrefix, errorPolicy) {
      process.referenceImage = resolveInputPath(referencePath);
      process.referenceIsFile = true;
      process.mode = processEnum(StarAlignment,"RegisterMatch");
      process.writeKeywords = true;
      process.generateMasks = false;
      process.generateDrizzleData = false;
      process.outputDirectory = canonicalPath(outputDirectory);
      process.outputExtension = ".xisf";
      process.outputPrefix = outputPrefix;
      process.outputPostfix = "_r";
      process.outputSampleFormat = processEnum(StarAlignment,"f32");
      process.hotPixelFilterRadius = 1;
      process.overwriteExistingFiles = false;
      process.onError = (errorPolicy | 0);
      process.useFileThreads = true;
      process.fileThreadOverload = 1.0;
      process.noGUIMessages = true;
   }

   function geometryFailuresOnly(text){
      const errors=String(text).split(/\r?\n/).filter(line=>/\*{3} Error:/i.test(line)).map(line=>line.replace(/^.*?\*{3} Error:\s*/i,'').trim());
      return errors.some(e=>/^Unable to find an initial linear transformation\.?$/i.test(e)) &&
         errors.every(e=>/^(Unable to find an initial linear transformation|No image could be registered)\.?$/i.test(e));
   }
   function registerImages(inputPaths, referencePath, outputDirectory, progressDialog, jobIndex, recoveryAttempt) {
      ensureDirectory(outputDirectory);
      const diagStart=recoveryAttempt?0:resourceConsole().length;
      let registeredByIndex = [];
      let failureReasons = [];
      let initialFailures = [];
      const duplicateNames = hasDuplicateBaseNames(inputPaths);

      if (!duplicateNames) {
         let batchTargets = [];
         for (let inputIndex = 0; inputIndex < inputPaths.length; ++inputIndex) {
            const expectedPath = outputPathForInput(inputPaths[inputIndex], outputDirectory, "B_", "_r", ".xisf");
            if (fileExists(expectedPath)) {
               registeredByIndex[inputIndex] = expectedPath;
            } else if (samePath(inputPaths[inputIndex], referencePath)) {
               registeredByIndex[inputIndex] = copyImageToOutput(inputPaths[inputIndex], expectedPath);
            } else {
               batchTargets.push([inputIndex, inputPaths[inputIndex], expectedPath]);
            }
         }

         if (batchTargets.length > 0) {
            if (progressDialog)
               progressDialog.updateOperation(
                  jobIndex, "Batch StarAlignment", 0, batchTargets.length,
                  "Loading the reference once for " + String(batchTargets.length) + " targets");
            const batchProcess = new StarAlignment;
            configureStarAlignment(
               batchProcess, referencePath, outputDirectory, "B_", processEnum(StarAlignment,"Continue"));
            batchProcess.targets = batchTargets.map(function (targetItem) {
               return [true, true, resolveInputPath(targetItem[1])];
            });
            try {
               executeManagedFileBatch(batchProcess,"StarAlignment","targets");
            } catch (batchError) {
               if(batchError.astroHogResourceFailure||batchError.astroHogFatalBatchFailure||betaCancelRequested)throw batchError;
               console.warningln("<end><cbr>Batch StarAlignment reported an exception; completed target outputs will still be inspected: " + String(batchError));
            }
            for (let batchIndex = 0; batchIndex < batchTargets.length; ++batchIndex) {
               const target = batchTargets[batchIndex];
               if (fileExists(target[2]))
                  registeredByIndex[target[0]] = target[2];
               else {
                  initialFailures.push(target[0]);
                  failureReasons[target[0]] = "Primary batch registration failed";
               }
            }
         }
      } else {
         console.warningln("<end><cbr>Duplicate input basenames prevent collision-safe batch output; using individual registration for this chunk.");
         for (let sequentialIndex = 0; sequentialIndex < inputPaths.length; ++sequentialIndex) {
            if (progressDialog)
               progressDialog.updateOperation(
                  jobIndex, "Registering lights", sequentialIndex, inputPaths.length,
                  displayFileName(inputPaths[sequentialIndex]));
            try {
               registeredByIndex[sequentialIndex] = registerOne(
                  inputPaths[sequentialIndex], referencePath, outputDirectory,
                  "R" + String(sequentialIndex + 1) + "_");
            } catch (sequentialError) {
               if(sequentialError.astroHogResourceFailure||sequentialError.astroHogFatalBatchFailure||betaCancelRequested)throw sequentialError;
               initialFailures.push(sequentialIndex);
               failureReasons[sequentialIndex] = String(sequentialError);
            }
         }
      }

      for (let failedListIndex = 0; failedListIndex < initialFailures.length; ++failedListIndex) {
         const failedIndex = initialFailures[failedListIndex];
         let candidateIndices = [];
         for (let candidateIndex = 0; candidateIndex < registeredByIndex.length; ++candidateIndex)
            if (registeredByIndex[candidateIndex] && !samePath(inputPaths[candidateIndex], referencePath))
               candidateIndices.push(candidateIndex);
         candidateIndices.sort(function (leftIndex, rightIndex) {
            return Math.abs(leftIndex - failedIndex) - Math.abs(rightIndex - failedIndex);
         });

         const attempts = Math.min(5, candidateIndices.length);
         for (let attemptIndex = 0; attemptIndex < attempts && !registeredByIndex[failedIndex]; ++attemptIndex) {
            const alternateIndex = candidateIndices[attemptIndex];
            if (progressDialog)
               progressDialog.updateOperation(
                  jobIndex, "Registration recovery", attemptIndex, attempts,
                  displayFileName(inputPaths[failedIndex]) + " via nearby registered frame " + String(alternateIndex + 1));
            try {
               registeredByIndex[failedIndex] = registerOne(
                  inputPaths[failedIndex], registeredByIndex[alternateIndex], outputDirectory,
                  "F" + String(failedIndex + 1) + "A" + String(attemptIndex + 1) + "_");
            } catch (retryError) {
               if(retryError.astroHogResourceFailure||retryError.astroHogFatalBatchFailure||betaCancelRequested)throw retryError;
               failureReasons[failedIndex] = String(retryError);
            }
         }
      }

      // Alternate descriptor matching, with unchanged geometric validation.
      for(let n=0;n<initialFailures.length;++n){
         const idx=initialFailures[n];if(registeredByIndex[idx])continue;
         const candidates=[referencePath].concat(registeredByIndex.map((p,i)=>({p:p,i:i})).filter(v=>v&&v.p).sort((a,b)=>Math.abs(a.i-idx)-Math.abs(b.i-idx)).slice(0,2).map(v=>v.p));
         for(let k=0;k<candidates.length&&!registeredByIndex[idx];++k){
            if(progressDialog)progressDialog.updateOperation(jobIndex,"Triangle registration recovery",k,candidates.length,displayFileName(inputPaths[idx]));
            try{registeredByIndex[idx]=registerOne(inputPaths[idx],candidates[k],outputDirectory,"T"+(idx+1)+"A"+(k+1)+"_",true);}
            catch(e){if(e.astroHogResourceFailure||e.astroHogFatalBatchFailure||betaCancelRequested)throw e;failureReasons[idx]=String(e);}
         }
      }
      let registeredPaths = [];
      let failures = [];
      for (let resultIndex = 0; resultIndex < inputPaths.length; ++resultIndex) {
         if (registeredByIndex[resultIndex]) {
            registeredPaths.push(registeredByIndex[resultIndex]);
         } else {
            failures.push({
               inputPath: inputPaths[resultIndex],
               reason: failureReasons[resultIndex] || "No registered output was generated"
            });
            console.warningln("<end><cbr>Quarantining unregistered light: " + inputPaths[resultIndex] +
               " — " + (failureReasons[resultIndex] || "No registered output was generated"));
         }
      }
      // A common-reference failure needs a new coordinate system for the WHOLE
      // chunk. Never mix outputs from different reference geometries.
      if (!recoveryAttempt && inputPaths.length >= 3 && failures.length/inputPaths.length>=0.25) {
         const alternatives = inputPaths.filter(function(path) { return !samePath(path,referencePath); });
         const ranked=alternatives.map(p=>({p:p,score:sampledRegistrationScore(p,true,512).score})).sort((a,b)=>b.score-a.score);
         const candidates = [ranked.length?ranked[0].p:null, alternatives[Math.floor(alternatives.length/2)]];
         let bestResult={registeredPaths:registeredPaths,referencePath:referencePath,failures:failures,usedBatchMode:!duplicateNames};
         const tried = {};
         for (let retry=0;retry<candidates.length;++retry) {
            const candidate=candidates[retry];
            if (!candidate || tried[candidate]) continue;
            tried[candidate]=true;
            console.warningln("<end><cbr>Common-reference failure: retrying the entire chunk against " + candidate);
            const recovered=registerImages(inputPaths,candidate,
               outputDirectory+"/rescue_"+stableHashText(candidate),progressDialog,jobIndex,true);
            if (recovered.registeredPaths.length > bestResult.registeredPaths.length) bestResult=recovered;
            if(bestResult.registeredPaths.length===inputPaths.length)return bestResult;
         }
         if(bestResult.registeredPaths.length>1)return bestResult;
         const failure=new Error("Only the reference registered out of "+inputPaths.length+
            " lights, including alternate-reference retries. No one-frame master will be published. Inspect calibration, pointing groups and star profiles for this chunk.");
         if(!betaCancelRequested && geometryFailuresOnly(resourceConsole().slice(diagStart))){
            failure.geometryExclusion=true;
            failure.qualityRejected=inputPaths.map(p=>({inputPath:p,reason:"No aligned stack after alternate references; group withheld"}));
         }
         throw failure;
      }
      if (registeredPaths.length === 0)
         throw new Error("No light in this chunk could be registered.");
      if (progressDialog)
         progressDialog.updateOperation(
            jobIndex, "Registration", registeredPaths.length, inputPaths.length,
            String(registeredPaths.length) + " registered; " + String(failures.length) + " quarantined");
      return {
         registeredPaths: registeredPaths,
         referencePath: referencePath,
         failures: failures,
         usedBatchMode: !duplicateNames
      };
   }

   function estimateNoise(path) {
      let windows = [];
      try {
         windows = ImageWindow.open(resolveInputPath(path));
         if (!windows || windows.length === 0)
            return Number.POSITIVE_INFINITY;
         const estimate = windows[0].mainView.image.noiseMRS();
         if (estimate && estimate.length > 0 && isFinite(estimate[0]))
            return Number(estimate[0]);
      } catch (error) {
         console.warningln("<end><cbr>Noise measurement failed for " + path + ": " + String(error));
      } finally {
         for (let i = 0; i < windows.length; ++i)
            windows[i].forceClose();
      }
      return Number.POSITIVE_INFINITY;
   }

   function selectRegistrationReference(paths, progressCallback) {
      if (paths.length === 0)
         throw new Error("No calibrated frames are available for reference selection.");
      if (paths.length === 1) {
         console.noteln("<end><cbr>Single-light chunk: using the only frame as registration reference without a redundant noise scan.");
         if (progressCallback)
            progressCallback(1, 1, "Selected " + displayFileName(paths[0]));
         return paths[0];
      }
      let bestPath = paths[0];
      let bestNoise = Number.POSITIVE_INFINITY;
      for (let i = 0; i < paths.length; ++i) {
         if (progressCallback)
            progressCallback(i, paths.length, "Measuring " + displayFileName(paths[i]));
         const noise = estimateNoise(paths[i]);
         if (noise < bestNoise) {
            bestNoise = noise;
            bestPath = paths[i];
         }
      }
      console.noteln("<end><cbr>Registration reference: " + bestPath +
         (isFinite(bestNoise) ? " (MRS noise " + bestNoise.toPrecision(5) + ")" : " (deterministic fallback)"));
      if (progressCallback)
         progressCallback(paths.length, paths.length, "Selected " + displayFileName(bestPath));
      return bestPath;
   }

   function referenceStarProfile(data,width,height,star) {
      const sky=[],pixels=[];
      for(let dy=-18;dy<=18;++dy)for(let dx=-18;dx<=18;++dx){
         const r2=dx*dx+dy*dy;if(r2>324)continue;
         const x=star.x+dx,y=star.y+dy;if(x<0||y<0||x>=width||y>=height)return null;
         const value=Number(data[y*width+x]);if(!isFinite(value)||value===0)return null;
         if(r2>=196)sky.push(value);if(r2<=144)pixels.push({x:dx,y:dy,value:value});
      }
      const background=numericMedian(sky),noise=robustSigma(sky);
      if(!(noise>0))return null;
      let sum=0,sx=0,sy=0,sxx=0,syy=0,sxy=0;
      pixels.forEach(function(p){
         const w=p.value-background;if(w<2*noise)return;
         sum+=w;sx+=w*p.x;sy+=w*p.y;sxx+=w*p.x*p.x;syy+=w*p.y*p.y;sxy+=w*p.x*p.y;
      });
      if(!(sum>30*noise*Math.sqrt(pixels.length)))return null;
      const cx=sx/sum,cy=sy/sum;if(cx*cx+cy*cy>9)return null;
      const xx=sxx/sum-cx*cx,yy=syy/sum-cy*cy,xy=sxy/sum-cx*cy;
      const trace=xx+yy,delta=Math.sqrt(Math.max(0,(xx-yy)*(xx-yy)+4*xy*xy));
      const major=(trace+delta)/2,minor=(trace-delta)/2;
      if(!(minor>0.3)||!(major>0))return null;
      const eccentricity=Math.sqrt(Math.max(0,1-minor/major));
      if(eccentricity>0.8)return null;
      return {radius:Math.sqrt(trace),eccentricity:eccentricity};
   }

   function controlApertureFlux(data,width,height,star) {
      const sky=[];let signal=0,count=0;
      for(let dy=-30;dy<=30;++dy)for(let dx=-30;dx<=30;++dx){
         const r2=dx*dx+dy*dy;if(r2>900)continue;
         const x=star.x+dx,y=star.y+dy;if(x<0||y<0||x>=width||y>=height)return null;
         const value=Number(data[y*width+x]);if(!isFinite(value)||value===0)return null;
         if(r2<=324){if(value>=0.98)return null;signal+=value;++count;}
         else if(r2>=576)sky.push(value);
      }
      const background=numericMedian(sky),noise=robustSigma(sky),flux=signal-count*background;
      const error=Math.max(1e-14,noise*Math.sqrt(count*(1+count/sky.length)));
      return flux>20*error?{flux:flux,error:error}:null;
   }

   function compareControlSamples(average,globalRejected,localRejected,width,height) {
      const stars=blockStars(average,width,height),globalRatios=[],localRatios=[],used=[];
      stars.forEach(function(star){
         if(star.x<31||star.y<31||star.x>=width-31||star.y>=height-31)return;
         if(used.some(function(other){return Math.pow(star.x-other.x,2)+Math.pow(star.y-other.y,2)<40*40;}))return;
         const a=controlApertureFlux(average,width,height,star),g=controlApertureFlux(globalRejected,width,height,star),l=controlApertureFlux(localRejected,width,height,star);
         if(!a||!g||!l)return;
         used.push(star);
         globalRatios.push(g.flux/a.flux);localRatios.push(l.flux/a.flux);
      });
      return {apertures:globalRatios.length,globalRejectionToAverage:numericMedian(globalRatios),
         localRejectionToAverage:numericMedian(localRatios),
         globalLogScatter:robustSigma(globalRatios.map(function(v){return Math.log(v);})),
         localLogScatter:robustSigma(localRatios.map(function(v){return Math.log(v);}))};
   }

   function compareIntegrationControls(averagePath,globalRejectedPath,localRejectedPath) {
      const paths=[averagePath,globalRejectedPath,localRejectedPath],windows=[],cells=[];
      try {
         paths.forEach(function(path){const opened=ImageWindow.open(resolveInputPath(path));
            if(!opened||opened.length!==1){(opened||[]).forEach(function(w){w.forceClose();});throw new Error("Cannot open integration comparison: "+path);}
            windows.push(opened[0]);});
         const images=windows.map(function(w){return w.mainView.image;}),w=images[0].width,h=images[0].height;
         if(images.some(function(image){return image.width!==w||image.height!==h;}))throw new Error("Integration controls have incompatible pixel dimensions.");
         const block=Math.min(512,w,h);
         for(let gy=0;gy<3;++gy)for(let gx=0;gx<3;++gx){
            const x=Math.max(0,Math.min(w-block,Math.floor((gx+.5)*w/3-block/2))),y=Math.max(0,Math.min(h-block,Math.floor((gy+.5)*h/3-block/2)));
            const rect=new Rect(x,y,x+block,y+block);
            const samples=images.map(function(image){return readImageSamples(image,rect,0);});
            const measured=compareControlSamples(samples[0],samples[1],samples[2],block,block);
            measured.gx=gx;measured.gy=gy;cells.push(measured);processEvents();
         }
         return {recipe:"SAME_REGISTERED_INPUTS_WEIGHTED_AVERAGE_GLOBAL_REJECTION_LOCAL_REJECTION_1",
            paths:paths,cells:cells,referenceGeometry:"Identical registered pixel grid; no resampling in this comparison",
            note:"Common apertures can contain blends; counts are not independent stellar measurements. Diagnostic ratios, not calibrated SNR. A uniform ratio may reflect normalization units; spatial changes and control-to-control differences matter. Null ratios mean insufficient suitable stars."};
      } finally {windows.forEach(function(w){if(!w.isNull)w.forceClose();});}
   }

   // Compare the same detector regions only among similarly framed lights.
   // A deficit is a review flag, not proof of an obstruction.
   function regionalStarFlags(details){
      const rows=details.filter(d=>d.measurement.score>0 && d.measurement.regionalStars && d.measurement.sampleSize===192);
      if(rows.length<4)return [];
      const flags=[];
      rows.forEach(d=>{
         const peers=rows.filter(e=>e!==d),low=[],normal=[];
         for(let k=0;k<9;k++){
            const typical=numericMedian(peers.map(e=>e.measurement.regionalStars[k]));
            if(typical<10)continue;
            const ratio=d.measurement.regionalStars[k]/typical;
            if(ratio<=.25)low.push(k);
            if(ratio>=.70)normal.push(k);
         }
         const adjacent=low.some(k=>low.some(j=>Math.abs(k%3-j%3)+Math.abs(Math.floor(k/3)-Math.floor(j/3))===1));
         if(adjacent && normal.length>=2)flags.push({path:d.path,lowRegions:low.map(k=>k+1),normalRegions:normal.length});
      });
      return flags;
   }
   function sampledRegistrationScore(path,shapeAware,sampleSize) {
      resourceGuardAllocation("sampledRegistrationScore",resourceGeometry([path]).imageBytes*2+256*1024*1024);
      let windows=[];
      try {
         windows=ImageWindow.open(resolveInputPath(path));
         if(windows.length!==1)throw new Error("Cannot read reference candidate.");
         const image=windows[0].mainView.image;
         const block=Math.min(sampleSize||192,image.width,image.height);
         let count=0,cells=0;const regionalStars=[],noises=[],radii=[],eccentricities=[];
         for(let gy=0;gy<3;++gy)for(let gx=0;gx<3;++gx){
            const x=Math.max(0,Math.min(image.width-block,Math.floor((gx+.5)*image.width/3-block/2)));
            const y=Math.max(0,Math.min(image.height-block,Math.floor((gy+.5)*image.height/3-block/2)));
            const data=readImageSamples(image,new Rect(x,y,x+block,y+block),0);
            let stars=blockStars(data,block,block);
            regionalStars.push(stars.length);
            if(shapeAware){
               const profiles=stars.map(function(star){
                  if(stars.some(function(other){return other!==star && Math.pow(star.x-other.x,2)+Math.pow(star.y-other.y,2)<30*30;}))return null;
                  return referenceStarProfile(data,block,block,star);
               }).filter(function(profile){return profile!==null;});
               profiles.forEach(function(profile){radii.push(profile.radius);eccentricities.push(profile.eccentricity);});
               count+=profiles.length;if(profiles.length)++cells;
            } else {count+=stars.length;if(stars.length)++cells;}
            const differences=[];
            for(let py=1;py<block-1;py+=3)for(let px=1;px<block-1;px+=3){
               const k=py*block+px,a=Number(data[k-1]),b=Number(data[k]),c=Number(data[k+1]);
               if(isFinite(a)&&isFinite(b)&&isFinite(c)&&a!==0&&b!==0&&c!==0)differences.push(a-2*b+c);
            }
            const noise=robustSigma(differences)/Math.sqrt(6);if(noise>0)noises.push(noise);
         }
         const noise=numericMedian(noises);
         const radius=shapeAware?numericMedian(radii):1,eccentricity=shapeAware?numericMedian(eccentricities):0;
         return {regionalStars:regionalStars,sampleSize:block,stars:count,cells:cells,noise:noise,radius:radius,eccentricity:eccentricity,
            score:count>=6 && cells>=3 && noise>0 && radius>0?count/(noise*radius*radius*(1+eccentricity)):0};
      } finally {windows.forEach(function(w){if(!w.isNull)w.forceClose();});}
   }

   function selectFastRegistrationReference(paths,directory,progress,shapeAware,rejected) {
      const marker=directory+"/registration-reference.json",key=pathListKey(paths);
      if(fileExists(marker)){
         const saved=readJson(marker);
         if(saved.inputKey===key && paths.indexOf(saved.referencePath)>=0 && fileExists(saved.referencePath)){
            if(progress)progress(paths.length,paths.length,"Reusing cached registration reference");
            (saved.qualityRejected||[]).forEach(f=>rejected.push(f));
            return saved.referencePath;
         }
         throw new Error("Registration reference checkpoint does not match these inputs; use a new chunk revision.");
      }
      // Older partial runs have registered images but no reference checkpoint.
      // Reproduce the old deterministic selection to avoid mixing geometries.
      const legacy= listFilesByExtension(directory,".xisf").length>0;
      let reference=paths[0],details=[],fallback=false;
      if(legacy)reference=selectRegistrationReference(paths,progress);
      else if(paths.length){
         let best=-1;
         paths.forEach(function(path,index){
            if(progress)progress(index,paths.length,"Sampling stars/noise: "+displayFileName(path));
            let measured=sampledRegistrationScore(path,shapeAware);
            if(!shapeAware && !(measured.score>0)){
               const small=measured;measured=sampledRegistrationScore(path,false,512);
               console.noteln("Quality recheck: "+path+" 192px="+JSON.stringify(small)+" 512px="+JSON.stringify(measured));
               if(!(measured.score>0)){const reason="Insufficient distributed stars after expanded sampling: "+measured.stars+" stars in "+measured.cells+"/9 regions";
                  rejected.push({inputPath:path,reason:reason});console.warningln((blinkSession&&blinkSession.tryFlagged?"QUALITY FLAG (trying): ":"QUALITY EXCLUDED: ")+path+" — "+reason);}
            }
            details.push({path:path,measurement:measured});
            console.noteln("<end><cbr>Reference sample: "+displayFileName(path)+" "+JSON.stringify(measured));
            if(measured.score>best){best=measured.score;reference=path;}
         });
         const flags=regionalStarFlags(details);
         flags.forEach(f=>console.warningln("QUALITY REVIEW (retained): "+f.path+" — localized star loss in regions "+f.lowRegions.join(",")+" of 9; inspect for obstruction."));
         if(flags.some(f=>f.path===reference)){
            const clean=details.filter(d=>d.measurement.score>0&&!flags.some(f=>f.path===d.path));
            if(clean.length){clean.sort((a,b)=>b.measurement.score-a.measurement.score);reference=clean[0].path;best=clean[0].measurement.score;}
         }
         if(!(best>0)&&shapeAware){
            console.warningln("<end><cbr>No reference passed the 192-pixel shape samples; retrying with 512-pixel regions. This is a sampling limitation, not a failed StarAlignment test.");
            paths.forEach(function(path,index){
               if(progress)progress(index,paths.length,"Expanded reference samples: "+displayFileName(path));
               const measured=sampledRegistrationScore(path,true,512);details.push({path:path,measurement:measured});
               console.noteln("<end><cbr>Expanded reference sample: "+displayFileName(path)+" "+JSON.stringify(measured));
               if(measured.score>best){best=measured.score;reference=path;}
            });
            if(!(best>0)){
               fallback=true;
               console.warningln("<end><cbr>No candidate passed sampled shape criteria. Falling back to native full-image MRS noise selection; shape-based reference quality is unverified. Integration comparisons will still run; StarAlignment independently validates registration.");
               reference=selectRegistrationReference(paths,progress);
               best=1;
            }
         }
         if(!(best>0)&&blinkSession&&blinkSession.tryFlagged){
            reference=selectRegistrationReference(paths,progress);fallback=true;best=1;
            console.warningln("No sample passed. Trying full-image reference selection and native registration.");
         }
         if(!(best>0)){const err=new Error("All lights failed the distributed-star quality check.");err.qualityRejected=rejected.slice();throw err;}
      }
      saveJson(marker,{inputKey:key,referencePath:reference,qualityRejected:rejected,method:legacy?"LEGACY_FULL_MRS":fallback?"SHAPE_SAMPLING_FALLBACK_FULL_MRS":shapeAware?"ISOLATED_STAR_MOMENTS_ADAPTIVE_3":"SAMPLED_STARS_HIGHPASS_1",measurements:details});
      console.noteln("<end><cbr>Registration reference: "+reference+" ("+(legacy?"legacy full MRS":fallback?"full MRS fallback; shape quality unverified":shapeAware?"isolated star shape and noise":"sampled stars/high-pass noise")+")");
      if(progress)progress(paths.length,paths.length,"Selected "+displayFileName(reference));
      return reference;
   }

   function listFilesByExtension(directory, extension) {
      let result = [];
      const find = new FileFind;
      if (!find.begin(canonicalPath(directory) + "/*"))
         return result;
      do {
         if (!find.isDirectory && File.extractExtension(find.name).toLowerCase() === extension.toLowerCase())
            result.push(canonicalPath(directory) + "/" + find.name);
      } while (find.next());
      find.end();
      result.sort();
      return result;
   }

   function configureLocalNormalizationExecution(process) {
      process.onError = processEnum(LocalNormalization,"OnError_Abort");
   }

   function localNormalizeOne(inputPath, referencePath, outputDirectory, prefix) {
      ensureDirectory(outputDirectory);
      const expected = outputPathForInput(inputPath, outputDirectory, prefix, "_n", ".xnml");
      if (fileExists(expected)) {
         console.noteln("<end><cbr>Reusing normalization data: " + expected);
         return expected;
      }
      const beforeFiles = listFilesByExtension(outputDirectory, ".xnml");
      let before = {};
      for (let beforeIndex = 0; beforeIndex < beforeFiles.length; ++beforeIndex)
         before[beforeFiles[beforeIndex].toLowerCase()] = true;
      const process = new LocalNormalization;
      process.referencePathOrViewId = resolveInputPath(referencePath);
      process.referenceIsView = false;
      process.targetItems = [[true, resolveInputPath(inputPath)]];
      process.scale = 512;
      process.noScale = false;
      // PixInsight 1.9.4 exposes this as an unsigned enumeration, not a
      // Boolean. Zero is the module's "never generate normalized images"
      // mode; we only need the XNML normalization-data sidecars here.
      process.generateNormalizedImages = 0;
      process.generateNormalizationData = true;
      process.showBackgroundModels = false;
      process.showRejectionMaps = false;
      // This is also an unsigned output mode in PixInsight 1.9.4.
      process.plotNormalizationFunctions = 0;
      process.outputDirectory = canonicalPath(outputDirectory);
      process.outputPrefix = prefix;
      process.outputPostfix = "_n";
      process.overwriteExistingFiles = false;
      configureLocalNormalizationExecution(process);
      process.noGUIMessages = true;
      if (!executeManagedFileBatch(process,"LocalNormalization","targetItems"))
         throw new Error("LocalNormalization was canceled or failed for " + inputPath);
      if (fileExists(expected))
         return expected;
      const afterFiles = listFilesByExtension(outputDirectory, ".xnml");
      for (let afterIndex = 0; afterIndex < afterFiles.length; ++afterIndex)
         if (before[afterFiles[afterIndex].toLowerCase()] === undefined)
            return afterFiles[afterIndex];
      throw new Error("LocalNormalization completed but no XNML data file was found for " + inputPath);
   }

   function localNormalizeBatch(inputPaths, referencePath, outputDirectory) {
      ensureDirectory(outputDirectory);
      if (inputPaths.length === 0)
         return [];

      // XNML sidecars use the registered target's basename when normalized
      // image generation is disabled.  Keep this lookup stable so a resumed
      // run can reuse sidecars produced by either WBPP or an earlier version
      // of AstroHog.
      let expectedPaths = [];
      for (let pathIndex = 0; pathIndex < inputPaths.length; ++pathIndex)
         expectedPaths.push(canonicalPath(outputDirectory) + "/" + fileBaseName(inputPaths[pathIndex]) + ".xnml");

      // Two registered inputs with the same basename would write the same
      // XNML file.  Retain the collision-safe sequential path for that rare
      // case; normal chunks take the single batched path below.
      if (hasDuplicateBaseNames(inputPaths)) {
         console.warningln("<end><cbr>Duplicate registered basenames prevent collision-safe batch LocalNormalization; using individual normalization calls for this chunk.");
         let sequentialPaths = [];
         for (let sequentialIndex = 0; sequentialIndex < inputPaths.length; ++sequentialIndex)
            sequentialPaths.push(localNormalizeOne(
               inputPaths[sequentialIndex], referencePath, outputDirectory,
               "N" + String(sequentialIndex + 1) + "_"));
         return sequentialPaths;
      }

      let pendingInputs = [];
      for (let expectedIndex = 0; expectedIndex < expectedPaths.length; ++expectedIndex)
         if (!fileExists(expectedPaths[expectedIndex]))
            pendingInputs.push(inputPaths[expectedIndex]);
      if (pendingInputs.length === 0) {
         console.noteln("<end><cbr>Reusing batched LocalNormalization data for " + String(expectedPaths.length) + " targets");
         return expectedPaths;
      }

      const process = new LocalNormalization;
      process.referencePathOrViewId = resolveInputPath(referencePath);
      process.referenceIsView = false;
      process.targetItems = pendingInputs.map(function (inputPath) {
         return [true, resolveInputPath(inputPath)];
      });
      process.scale = 512;
      process.noScale = false;
      // Keep only normalization data.  The batched process reuses its
      // reference star/background model across all targets, which avoids the
      // multi-minute per-frame restart seen in the previous implementation.
      process.generateNormalizedImages = 0;
      process.generateNormalizationData = true;
      process.showBackgroundModels = false;
      process.showRejectionMaps = false;
      process.plotNormalizationFunctions = 0;
      process.outputDirectory = canonicalPath(outputDirectory);
      process.outputPrefix = "";
      process.outputPostfix = "";
      process.overwriteExistingFiles = false;
      configureLocalNormalizationExecution(process);
      process.noGUIMessages = true;
      console.noteln("<end><cbr>Running memory-bounded LocalNormalization batches for " + String(pendingInputs.length) +
         " pending targets; reusing " + String(inputPaths.length - pendingInputs.length) + " existing sidecars");
      if (!executeManagedFileBatch(process,"LocalNormalization","targetItems"))
         throw new Error("LocalNormalization was canceled or failed for the batched target set.");

      let missing = [];
      for (let resultIndex = 0; resultIndex < expectedPaths.length; ++resultIndex)
         if (!fileExists(expectedPaths[resultIndex]))
            missing.push(expectedPaths[resultIndex]);
      if (missing.length > 0)
         throw new Error("LocalNormalization completed but did not write all XNML data files. Missing: " + missing.join(", "));
      return expectedPaths;
   }

   function displayNumber(value, digits, suffix) {
      if (value === null || value === undefined)
         return "Unknown";
      return Number(value).toFixed(digits).replace(/\.0+$/, "") + suffix;
   }

   function binningLabel(frame) {
      if (frame.binX === null || frame.binY === null)
         return "Unknown binning";
      return String(frame.binX) + "x" + String(frame.binY);
   }

   function frameGroupLabel(frame) {
      const exposure = displayNumber(frame.exposureSeconds, 3, " s");
      if (frame.frameType === "LIGHT")
         return frame.filter + " | " + exposure;
      if (frame.frameType === "DARK")
         return exposure;
      if (frame.frameType === "FLAT")
         return frame.filter + " | " + exposure;
      if (frame.frameType === "BIAS")
         return exposure;
      if (frame.frameType === "DARK_FLAT")
         return exposure;
      return "Unclassified";
   }

   function createFrameTree(parent) {
      const tree = new TreeBox(parent);
      tree.numberOfColumns = 7;
      tree.headerVisible = true;
      tree.rootDecoration = true;
      tree.alternateRowColor = true;
      tree.multipleSelection = true;
      tree.setHeaderText(0, "File / Group");
      tree.setHeaderText(1, "Filter");
      tree.setHeaderText(2, "Exposure");
      tree.setHeaderText(3, "Temperature");
      tree.setHeaderText(4, "Camera");
      tree.setHeaderText(5, "Binning");
      tree.setHeaderText(6, "Warnings");
      tree.setColumnWidth(0, 470);
      tree.setColumnWidth(1, 75);
      tree.setColumnWidth(2, 85);
      tree.setColumnWidth(3, 95);
      tree.setColumnWidth(4, 150);
      tree.setColumnWidth(5, 70);
      tree.setColumnWidth(6, 310);
      return tree;
   }

   function compareNullableNumbers(leftValue, rightValue) {
      const leftNumber = leftValue === null || leftValue === undefined ? Number.POSITIVE_INFINITY : Number(leftValue);
      const rightNumber = rightValue === null || rightValue === undefined ? Number.POSITIVE_INFINITY : Number(rightValue);
      return leftNumber < rightNumber ? -1 : (leftNumber > rightNumber ? 1 : 0);
   }

   function compareGroupFrames(frameType, leftFrame, rightFrame) {
      if (leftFrame === null || rightFrame === null)
         return leftFrame === null ? (rightFrame === null ? 0 : 1) : -1;
      if (frameType === "LIGHT" || frameType === "FLAT") {
         const filterOrder = leftFrame.filter.localeCompare(rightFrame.filter);
         if (filterOrder !== 0)
            return filterOrder;
      }
      const exposureOrder = compareNullableNumbers(leftFrame.exposureSeconds, rightFrame.exposureSeconds);
      if (exposureOrder !== 0)
         return exposureOrder;
      return frameGroupLabel(leftFrame).localeCompare(frameGroupLabel(rightFrame));
   }

   function exposureMatches(leftValue, rightValue) {
      return leftValue !== null && rightValue !== null && Math.abs(leftValue - rightValue) <= 0.001;
   }

   function distinctKnownValues(frames, propertyName) {
      let found = {};
      for (let i = 0; i < frames.length; ++i) {
         const value = frames[i][propertyName];
         if (value !== null && value !== undefined && String(value).length > 0 && String(value) !== "UNKNOWN")
            found[String(value)] = true;
      }
      return Object.keys(found);
   }

   function buildCalibrationPlan(frames) {
      frames=frames.filter(f=>!f.libraryExcluded);
      let lightGroups = {};
      let flats = [];
      let flatDarks = [];
      for (let i = 0; i < frames.length; ++i) {
         const frame = frames[i];
         if (frame.frameType === "LIGHT") {
            const groupName = frameGroupLabel(frame);
            if (lightGroups[groupName] === undefined)
               lightGroups[groupName] = [];
            lightGroups[groupName].push(frame);
         } else if (frame.frameType === "FLAT") {
            flats.push(frame);
         } else if (frame.frameType === "DARK_FLAT" || frame.frameType==="DARK") {
            flatDarks.push(frame);
         }
      }

      let plan = [];
      const groupNames = Object.keys(lightGroups).sort();
      for (let groupIndex = 0; groupIndex < groupNames.length; ++groupIndex) {
         const lightGroupName = groupNames[groupIndex];
         const lights = lightGroups[lightGroupName];
         const reference = lights[0];
         const compatible=matchingCalibrationInputs(reference,frames,lights);
         const matchingDarks=compatible.darkPaths;
         const matchingFlats = flats.filter(function (frame) {
            return compatible.flatPaths.indexOf(frame.path)>=0;
         });

         let flatExposureKeys = {};
         for (let flatIndex = 0; flatIndex < matchingFlats.length; ++flatIndex)
            flatExposureKeys[exposureKey(matchingFlats[flatIndex].exposureSeconds)] = matchingFlats[flatIndex].exposureSeconds;
         const flatExposureValues = Object.keys(flatExposureKeys).map(function (key) { return flatExposureKeys[key]; });
         const matchingFlatDarks = flatDarks.filter(function (frame) {
            if(compatible.flatDarkPaths.indexOf(frame.path)<0)return false;
            for (let exposureIndex = 0; exposureIndex < flatExposureValues.length; ++exposureIndex)
               if (exposureMatches(frame.exposureSeconds, flatExposureValues[exposureIndex]))
                  return true;
            return false;
         });
         let allFlatExposuresCovered = flatExposureValues.length > 0;
         for (let flatExposureIndex = 0; flatExposureIndex < flatExposureValues.length; ++flatExposureIndex) {
            const flatExposure = flatExposureValues[flatExposureIndex];
            let covered = false;
            for (let darkFlatIndex = 0; darkFlatIndex < matchingFlatDarks.length; ++darkFlatIndex)
               if (exposureMatches(matchingFlatDarks[darkFlatIndex].exposureSeconds, flatExposure)) {
                  covered = true;
                  break;
               }
            if (!covered)
               allFlatExposuresCovered = false;
         }

         const direct=p=>compatible.masterPaths.includes(p);
         let flatCalibrationMode = "Missing";
         if(compatible.flatPaths.some(direct))flatCalibrationMode="Master";
         else if (matchingFlats.length > 0 && allFlatExposuresCovered)
            flatCalibrationMode = "Flat-Darks";
         else if (matchingFlats.length > 0 && compatible.biasPaths.length > 0)
            flatCalibrationMode = "Biases";

         let processingBlockers = compatible.problems.slice();
         let calibrationWarnings = [];
         (compatible.sessions||[]).forEach(function(batch){
            ["darkPaths","flatPaths"].forEach(function(k){
               if(compatible[k].length&&!batch.inputs[k].length)calibrationWarnings.push("Missing "+k.replace("Paths","")+" for "+sessionKey(batch.lightPaths[0]));
            });
         });
         if (distinctKnownValues(lights, "camera").length > 1)
            processingBlockers.push("Light group contains multiple cameras");
         if (distinctKnownValues(lights, "binX").length > 1 || distinctKnownValues(lights, "binY").length > 1)
            processingBlockers.push("Light group contains multiple binning modes");
         if (matchingDarks.length === 0)
            calibrationWarnings.push("No compatible dark (check exposure, temperature and camera settings)");
         else if (matchingDarks.length < 3&&!matchingDarks.some(direct))
            calibrationWarnings.push("At least three matching darks are required");
         if (matchingFlats.length === 0)
            calibrationWarnings.push("No flat for " + reference.filter);
         else if (matchingFlats.length < 3&&flatCalibrationMode!=="Master")
            calibrationWarnings.push("At least three matching flats are required");
         else if (flatCalibrationMode === "Missing")
            calibrationWarnings.push("No matching flat-dark or bias");
         if (flatCalibrationMode === "Flat-Darks") {
            for (let validationExposureIndex = 0; validationExposureIndex < flatExposureValues.length; ++validationExposureIndex) {
               const validationExposure = flatExposureValues[validationExposureIndex];
               let matchingCount = 0;
               for (let validationDarkIndex = 0; validationDarkIndex < matchingFlatDarks.length; ++validationDarkIndex)
                  if (exposureMatches(matchingFlatDarks[validationDarkIndex].exposureSeconds, validationExposure))
                     ++matchingCount;
               if (matchingCount < 3&&!matchingFlatDarks.some(f=>f.isMaster&&exposureMatches(f.exposureSeconds,validationExposure)))
                  calibrationWarnings.push("At least three flat-darks are required at " + exposureKey(validationExposure) + " s");
            }
         } else if (flatCalibrationMode === "Biases" && compatible.biasPaths.length < 3&&!compatible.biasPaths.some(direct)) {
            calibrationWarnings.push("At least three biases are required");
         }

         const warnings = processingBlockers.concat(calibrationWarnings);

         plan.push({
            lightGroup: lightGroupName,
            filter: reference.filter,
            exposureSeconds: reference.exposureSeconds,
            lightFrames: lights.length,
            directDark:compatible.darkPaths.some(direct),directBias:compatible.biasPaths.some(direct),
            directFlat:compatible.flatPaths.some(direct),directFlatDark:compatible.flatDarkPaths.some(direct),
            darkFrames: matchingDarks.length,
            flatFrames: matchingFlats.length,
            flatDarkFrames: matchingFlatDarks.length,
            biasFrames: compatible.biasPaths.length,
            flatCalibrationMode: flatCalibrationMode,
            status: warnings.length === 0 ? "READY" : "INCOMPLETE",
            canProcessWithoutFullCalibration: processingBlockers.length === 0,
            processingBlockers: processingBlockers,
            calibrationWarnings: calibrationWarnings,
            warnings: warnings
         });
      }
      return plan;
   }

   function angularSeparationArcmin(ra1Deg, dec1Deg, ra2Deg, dec2Deg) {
      const degreesToRadians = Math.PI / 180;
      const dec1 = dec1Deg * degreesToRadians;
      const dec2 = dec2Deg * degreesToRadians;
      const deltaRa = (ra1Deg - ra2Deg) * degreesToRadians;
      let cosine = Math.sin(dec1) * Math.sin(dec2) + Math.cos(dec1) * Math.cos(dec2) * Math.cos(deltaRa);
      cosine = Math.max(-1, Math.min(1, cosine));
      return Math.acos(cosine) / degreesToRadians * 60;
   }

   function calibrationCompatible(a,b,temperature) {
      const fields=["gain","offset","binX","binY","width","height"];
      for(let i=0;i<fields.length;++i){const x=a[fields[i]],y=b[fields[i]];
         if(x!==null && x!==undefined && y!==null && y!==undefined && isFinite(x)&&isFinite(y) && Math.abs(x-y)>1e-6)return false;
      }
      if(a.camera && b.camera && a.camera!=="UNKNOWN" && b.camera!=="UNKNOWN" && a.camera!==b.camera)return false;
      if(temperature && a.temperatureC!==null && a.temperatureC!==undefined && b.temperatureC!==null && b.temperatureC!==undefined &&
         Math.abs(a.temperatureC-b.temperatureC)>2)return false;
      return true;
   }

   function sessionKey(path){
      const parts=path.replace(/\\/g,"/").split("/");
      for(let i=parts.length-2;i>=0;--i)
         if(/^(?:(?:DATE[_ -]?)?\d{4}[-_]\d{2}[-_]\d{2}|SESSION[_ -]+.+)$/i.test(parts[i]))return parts.slice(0,i+1).join("/");
      return "";
   }
   function sessionOf(f){
      return typeof f.sessionOverride==="string"?f.sessionOverride:sessionKey(f.path);
   }
   function sessionLabel(key){return key?key.split("/").pop():"Shared";}
   function sessionGroups(lights){
      const groups=new Map();
      lights.forEach(function(f){
         const key=JSON.stringify([sessionOf(f),f.calibrationOverride||{}]);
         if(!groups.has(key))groups.set(key,[]);
         groups.get(key).push(f);
      });
      return Array.from(groups.values());
   }
   function matchingCalibrationInputs(referenceLight,frames,lightFrames){
      const lights=lightFrames||[referenceLight],aggregate={sessions:[]};
      const pool=frames.filter(f=>!f.libraryExcluded&&["DARK","DARK_FLAT","FLAT","BIAS"].includes(f.frameType));
      const split=lights.some(f=>f.calibrationOverride||f.sessionOverride!==undefined)||
         pool.some(f=>f.sessionOverride!==undefined||sessionOf(f)&&lights.some(l=>sessionOf(l)));
      if(!split)return matchOneCalibration(referenceLight,pool,lights,null);
      sessionGroups(lights).forEach(function(batch){
         const inputs=matchOneCalibration(batch[0],pool,batch,sessionOf(batch[0]));
         aggregate.sessions.push({lightPaths:batch.map(f=>f.path),inputs:inputs});
         Object.keys(inputs).forEach(k=>aggregate[k]=Array.from(new Set((aggregate[k]||[]).concat(inputs[k]))));
      });
      return aggregate;
   }
   function matchOneCalibration(referenceLight, frames, lightFrames, session) {
      const lights=lightFrames||[referenceLight],choices=referenceLight.calibrationOverride||{};
      let darks = [];
      let flats = [];
      let flatDarks = [];
      let biases = [];
      for (let i = 0; i < frames.length; ++i) {
         const frame = frames[i];
         if(!lights.every(function(light){return calibrationCompatible(frame,light,frame.frameType==="DARK");}))continue;
         if (frame.frameType === "DARK" && exposureMatches(frame.exposureSeconds, referenceLight.exposureSeconds))
            darks.push(frame);
         else if (frame.frameType === "FLAT" && frame.filter === referenceLight.filter)
            flats.push(frame);
         else if (frame.frameType === "BIAS")
            biases.push(frame);
      }
      const problems=[],masterPaths=[];
      function prefer(list,label){
         const choice=choices[label];
         if(choice==="NONE")return [];
         if(choice&&choice!=="RAW"){
            const chosen=list.find(f=>f.isMaster&&f.path===choice);
            if(!chosen){problems.push("Selected "+label+" master unavailable or incompatible. Edit Calibration Plan.");return [];}
            masterPaths.push(chosen.path);return [chosen];
         }
         if(choice==="RAW")list=list.filter(f=>!f.isMaster);
         if(session!==null){
            const local=list.filter(f=>sessionOf(f)===session);
            list=local.length?local:list.filter(f=>!sessionOf(f));
         }
         const masters=list.filter(f=>f.isMaster);
         if(!masters.length)return list;
         if(masters.length>1){
            problems.push("Multiple compatible "+label+" masters. Choose in Calibration Plan: "+masters.map(f=>displayFileName(f.path)).join(", "));
            return [];
         }
         masterPaths.push(masters[0].path);return masters;
      }
      darks=prefer(darks,"dark");flats=prefer(flats,"flat");
      const readyFlat=flats.some(f=>f.isMaster);
      biases=prefer(biases,"bias");
      for (let darkFlatIndex = 0; darkFlatIndex < frames.length; ++darkFlatIndex) {
         const darkFlat = frames[darkFlatIndex];
         if (readyFlat||!["DARK","DARK_FLAT"].includes(darkFlat.frameType))
            continue;
         for (let flatIndex = 0; flatIndex < flats.length; ++flatIndex)
            if (exposureMatches(darkFlat.exposureSeconds, flats[flatIndex].exposureSeconds) &&
                flats.every(other=>!exposureMatches(other.exposureSeconds,darkFlat.exposureSeconds)||calibrationCompatible(darkFlat,other,true))) {
               flatDarks.push(darkFlat);
               break;
            }
      }
      const byTime=new Map();
      flatDarks.forEach(f=>{const k=exposureKey(f.exposureSeconds);if(!byTime.has(k))byTime.set(k,[]);byTime.get(k).push(f);});
      flatDarks=[];
      flats.forEach(f=>{
         if(!readyFlat&&f.exposureSeconds!==null){
            const k=exposureKey(f.exposureSeconds);
            if(!byTime.has(k))byTime.set(k,[]);
         }
      });
      byTime.forEach((list,k)=>flatDarks.push(...prefer(list,"flat-dark "+k+"s")));
      return {
         masterPaths:masterPaths,problems:problems,
         darkPaths: darks.map(function (frame) { return frame.path; }),
         flatPaths: flats.map(function (frame) { return frame.path; }),
         flatDarkPaths: flatDarks.map(function (frame) { return frame.path; }),
         biasPaths: biases.map(function (frame) { return frame.path; })
      };
   }

   function updateClusterCenter(cluster) {
      let x = 0;
      let y = 0;
      let z = 0;
      const degreesToRadians = Math.PI / 180;
      for (let i = 0; i < cluster.frames.length; ++i) {
         const ra = cluster.frames[i].rightAscensionDeg * degreesToRadians;
         const dec = cluster.frames[i].declinationDeg * degreesToRadians;
         x += Math.cos(dec) * Math.cos(ra);
         y += Math.cos(dec) * Math.sin(ra);
         z += Math.sin(dec);
      }
      const length = Math.sqrt(x * x + y * y + z * z);
      if (length > 0) {
         cluster.centerRaDeg = ((Math.atan2(y, x) / degreesToRadians) + 360) % 360;
         cluster.centerDecDeg = Math.asin(z / length) / degreesToRadians;
      }
   }

   function buildIntegrationPlan(frames, calibrationPlan, toleranceArcmin) {
      frames=frames.filter(f=>!f.libraryExcluded);
      let calibrationByGroup = {};
      for (let calibrationIndex = 0; calibrationIndex < calibrationPlan.length; ++calibrationIndex)
         calibrationByGroup[calibrationPlan[calibrationIndex].lightGroup] = calibrationPlan[calibrationIndex];

      let lightGroups = {};
      for (let frameIndex = 0; frameIndex < frames.length; ++frameIndex) {
         const frame = frames[frameIndex];
         if (frame.frameType !== "LIGHT")
            continue;
         const groupName = frameGroupLabel(frame);
         if (lightGroups[groupName] === undefined)
            lightGroups[groupName] = [];
         lightGroups[groupName].push(frame);
      }

      let jobs = [];
      const lightGroupNames = Object.keys(lightGroups).sort();
      for (let groupIndex = 0; groupIndex < lightGroupNames.length; ++groupIndex) {
         const lightGroupName = lightGroupNames[groupIndex];
         const groupFrames = lightGroups[lightGroupName];
         let clusters = [];
         let unresolved = [];
         for (let lightIndex = 0; lightIndex < groupFrames.length; ++lightIndex) {
            const light = groupFrames[lightIndex];
            if (light.rightAscensionDeg === null || light.declinationDeg === null) {
               unresolved.push(light);
               continue;
            }
            let bestCluster = null;
            let bestDistance = Number.POSITIVE_INFINITY;
            for (let clusterIndex = 0; clusterIndex < clusters.length; ++clusterIndex) {
               const distance = angularSeparationArcmin(
                  light.rightAscensionDeg, light.declinationDeg,
                  clusters[clusterIndex].centerRaDeg, clusters[clusterIndex].centerDecDeg);
               const candidate=clusters[clusterIndex], anchor=candidate.frames[0];
               const name=numberedPanelName(light), anchorName=numberedPanelName(anchor);
               if(name&&anchorName&&name!==anchorName)continue;
               let admissible=distance<=toleranceArcmin;
               if(!admissible&&name&&name===anchorName){
                  const limit=NAMED_PANEL_DRIFT_FRACTION*Math.min(groupingShortFieldArcmin(light),groupingShortFieldArcmin(anchor));
                  const anchorDistance=angularSeparationArcmin(light.rightAscensionDeg,light.declinationDeg,anchor.rightAscensionDeg,anchor.declinationDeg);
                  admissible=limit>0&&anchorDistance<=limit&&distance<=limit;
               }
               if (admissible && distance < bestDistance) {
                  bestDistance = distance;
                  bestCluster = clusters[clusterIndex];
               }
            }
            if (bestCluster === null) {
               bestCluster = {
                  centerRaDeg: light.rightAscensionDeg,
                  centerDecDeg: light.declinationDeg,
                  frames: []
               };
               clusters.push(bestCluster);
            }
            bestCluster.frames.push(light);
            updateClusterCenter(bestCluster);
         }

         clusters.sort(function (left, right) {
            if (left.centerRaDeg !== right.centerRaDeg)
               return left.centerRaDeg - right.centerRaDeg;
            return left.centerDecDeg - right.centerDecDeg;
         });
         const calibration = calibrationByGroup[lightGroupName];
         for (let outputIndex = 0; outputIndex < clusters.length; ++outputIndex) {
            const cluster = clusters[outputIndex];
            const reference = cluster.frames[0];
            const calibrationInputs = matchingCalibrationInputs(reference, frames, cluster.frames);
            let jobStatus = "BLOCKED_INCOMPATIBLE_LIGHTS";
            if(calibrationInputs.problems.length)jobStatus="BLOCKED_MASTER_CONFLICT";
            else if (calibration && calibration.status === "READY")
               jobStatus = "READY_FOR_WBPP";
            else if (calibration && calibration.canProcessWithoutFullCalibration)
               jobStatus = "READY_WITH_PARTIAL_CALIBRATION";
            jobs.push({
               jobId: safeKey(reference.filter) + "_" + exposureKey(reference.exposureSeconds) + "S_P" + String(outputIndex + 1),
               lightGroup: lightGroupName,
               filter: reference.filter,
               exposureSeconds: reference.exposureSeconds,
               centerRaDeg: cluster.centerRaDeg,
               centerDecDeg: cluster.centerDecDeg,
               pointingToleranceArcmin: toleranceArcmin,
               pointingSpanArcmin: Math.max.apply(null,cluster.frames.map(f=>angularSeparationArcmin(reference.rightAscensionDeg,reference.declinationDeg,f.rightAscensionDeg,f.declinationDeg))),
               lightFrames: cluster.frames.length,
               lightPaths: cluster.frames.map(function (frame) { return frame.path; }),
               calibrationInputs: calibrationInputs,
               outputSubdirectory: "wbpp/" + safeKey(reference.filter) + "_" + exposureKey(reference.exposureSeconds) + "S_P" + String(outputIndex + 1),
               processingStages: ["BUILD_CALIBRATION_MASTERS", "CALIBRATE", "MEASURE_REFERENCE", "REGISTER", "LOCAL_NORMALIZE_OPTIONAL", "INTEGRATE"],
               calibrationStatus: calibration ? calibration.status : "INCOMPLETE",
               calibrationPolicy: "USE_AVAILABLE_AND_WARN",
               integrationMethod: smallStackMethod(cluster.frames.length),
               status: jobStatus,
               requiresPlateSolveBeforeGrouping: false
            });
         }
         if (unresolved.length > 0) {
            const unresolvedReference = unresolved[0];
            const unresolvedCalibrationInputs = matchingCalibrationInputs(unresolvedReference, frames, unresolved);
            jobs.push({
               jobId: safeKey(unresolvedReference.filter) + "_" + exposureKey(unresolvedReference.exposureSeconds) + "S_UNRESOLVED",
               lightGroup: lightGroupName,
               filter: unresolvedReference.filter,
               exposureSeconds: unresolvedReference.exposureSeconds,
               centerRaDeg: null,
               centerDecDeg: null,
               pointingToleranceArcmin: toleranceArcmin,
               lightFrames: unresolved.length,
               lightPaths: unresolved.map(function (frame) { return frame.path; }),
               calibrationInputs: unresolvedCalibrationInputs,
               outputSubdirectory: "wbpp/" + safeKey(unresolvedReference.filter) + "_" + exposureKey(unresolvedReference.exposureSeconds) + "S_UNRESOLVED",
               processingStages: ["PLATE_SOLVE_OR_RECOVER_COORDINATES", "REBUILD_CHUNKS"],
               calibrationStatus: calibration ? calibration.status : "INCOMPLETE",
               status: "NEEDS_COORDINATES",
               requiresPlateSolveBeforeGrouping: true
            });
         }
      }
      const planned=[],lookup=frameMap(frames);
      jobs.forEach(function(job){
         const patterns=Array.from(new Set(job.lightPaths.map(p=>lookup[p.toLowerCase()].bayerPattern||"")));
         if(patterns.length>1){
            job.status="BLOCKED_MIXED_BAYER_PATTERNS";planned.push(job);return;
         }
         if(!patterns[0]){planned.push(job);return;}
         ["R","G","B"].forEach(function(channel){
            const id=channel+"_OSC_"+job.jobId;
            planned.push(Object.assign({},job,{jobId:id,outputSubdirectory:"wbpp/"+id,filter:channel,
               acquisitionFilter:job.filter,cfaPattern:patterns[0],lightPaths:job.lightPaths.slice()}));
         });
      });
      return planned;
   }

   function isRunnableJobStatus(status) {
      return status === "READY_FOR_WBPP" || status === "READY_WITH_PARTIAL_CALIBRATION";
   }

   function frameMap(frames) {
      let result = {};
      for (let i = 0; i < frames.length; ++i)
         result[frames[i].path.toLowerCase()] = frames[i];
      return result;
   }

   function pathListKey(paths) {
      return uniqueSorted(paths).join("|").toLowerCase();
   }

   function pathRevision(paths) {
      return stableHashText(PROCESSING_COMPATIBILITY_VERSION + "|" + pathListKey(paths));
   }

   // Decisions exist only across automatic restarts within one Run click.
   let blinkSession=null;
   function blinkRevision(job) {
      return blinkSession&&blinkSession.revisions.get(job.jobId)||"";
   }
   function jobRevisionToken(job, useLocalNormalization) {
      const inputs = job.calibrationInputs;
      useLocalNormalization=useLocalNormalization && job.localNormalizationOverride!==false;
      return stableHashText(
         PROCESSING_COMPATIBILITY_VERSION + "|LN=" + String(useLocalNormalization) +
         "|CALIBRATION_POLICY=USE_AVAILABLE_AND_WARN|" + blinkRevision(job) +
         (inputs.sessions?"SESSIONS1="+JSON.stringify(inputs.sessions)+"|":"")+
         (job.cfaPattern?"OSC1="+job.cfaPattern+job.filter+"|":"")+
         ((inputs.masterPaths||[]).length?"DIRECT1="+JSON.stringify([inputs.masterPaths,inputs.darkPaths,inputs.flatPaths,inputs.flatDarkPaths,inputs.biasPaths])+"|":"")+
         (job.cosmeticRecipe?"CC="+job.cosmeticRecipe+"|":"") +
         (job.tryFlaggedRevision?"TRY_FLAGGED_1|":"") +
         (job.registrationRecoveryRecipe ? "RECOVERY="+job.registrationRecoveryRecipe+"|" : "") +
         (job.integrationRepairRecipe ? "INTEGRATION_REPAIR="+job.integrationRepairRecipe+"|" : "") +
         pathListKey(job.lightPaths.concat(inputs.darkPaths, inputs.flatPaths, inputs.flatDarkPaths, inputs.biasPaths)));
   }

   function prepareFlaggedRevisions(jobs,root,ln,enabled){
      jobs.forEach(function(job){
         delete job.tryFlaggedRevision;
         if(!enabled)return;
         // A fully included normal stack already has the requested inputs.
         const token=jobRevisionToken(job,ln);
         const dir=projectOutputPath(root,job.outputSubdirectory+"/revisions/"+token);
         const saved=completedJobResult(job,dir,token,true);
         if(!saved||saved.registeredPaths.length!==job.lightPaths.length)job.tryFlaggedRevision=true;
      });
   }

   function prepareRegistrationRepairs(jobs, projectDirectory, useLocalNormalization) {
      let count=0;
      jobs.forEach(function(job) {
         if(blinkRevision(job)||job.registrationRecoveryRecipe || job.lightPaths.length<3) return;
         const token=jobRevisionToken(job,useLocalNormalization);
         const directory=projectOutputPath(projectDirectory,job.outputSubdirectory+"/revisions/"+token);
         const completed=completedJobResult(job,directory,token,true);
         if(completed && completed.registrationFailures.length>0 && (completed.registeredPaths.length===1 || completed.registrationFailures.length/job.lightPaths.length>=0.25)) {
            job.registrationRecoveryRecipe="DRIFT_RECOVERY_2";
            ++count;
            console.warningln("<end><cbr>Retrying heavily quarantined completed chunk "+job.jobId+"; other completed chunks remain reusable.");
         }
      });
      return count;
   }

   function writeJobState(jobDirectory, job, stage, status, details) {
      ensureDirectory(jobDirectory);
      saveJson(canonicalPath(jobDirectory) + "/job-state.json", {
         schemaVersion: PROJECT_SCHEMA_VERSION,
         generatorVersion: SCRIPT_VERSION,
         updatedUtc: (new Date()).toISOString(),
         jobId: job.jobId,
         stage: stage,
         status: status,
         details: details || {}
      });
   }

   function completedJobResult(job, jobDirectory, revisionToken, quiet) {
      const statePath = jobDirectory + "/job-state.json";
      if (!fileExists(statePath))
         return null;
      const state = relocatedCompletedState(readJson(statePath),parentDirectory(parentDirectory(parentDirectory(parentDirectory(jobDirectory)))));
      if (state.status !== "COMPLETE" || state.stage !== "INTEGRATE" || state.jobId !== job.jobId)
         return null;
      const result = state.details;
      const expectedMaster = jobDirectory + "/master/master_" + safeKey(job.jobId) + ".xisf";
      if (!result || result.status !== "COMPLETE" || result.revisionToken !== revisionToken ||
          result.jobDirectory !== jobDirectory || result.masterPath !== expectedMaster)
         return null;
      if (!fileExists(expectedMaster))
         return null;
      if (!Array.isArray(result.registeredPaths) || !Array.isArray(result.registrationFailures) ||
          result.registeredPaths.length === 0 ||
          result.registeredPaths.length + result.registrationFailures.length + (result.reviewSkipped||[]).length !== job.lightPaths.length)
         throw new Error("Completed chunk has inconsistent frame counts: " + statePath);

      // Validate the image container without decoding 61 million pixels.
      // Like the existing stage cache, revisions identify PATHS and settings,
      // not file contents. Source frames must remain unchanged in place.
      const format = new FileFormat(File.extractExtension(expectedMaster), true, false);
      const instance = new FileFormatInstance(format);
      try {
         const descriptions = instance.open(expectedMaster, "verbosity 0");
         if (!descriptions || descriptions.length !== 1)
            throw new Error("Completed panel master has no single readable image: " + expectedMaster);
      } finally {
         if (instance.isOpen)
            instance.close();
      }
      result.reusedCompletedMaster = true;
      result.reusedUtc = (new Date()).toISOString();
      const smallStackWarning = "Small stack: inspect percentile rejection maps and the panel master before mosaic assembly";
      result.integrationWarnings = result.integrationWarnings || [];
      if (result.registeredPaths.length >= 3 && result.registeredPaths.length < 8 &&
          result.integrationWarnings.indexOf(smallStackWarning) < 0)
         result.integrationWarnings.push(smallStackWarning);
      if (!quiet) {
         console.noteln("<end><cbr>Reusing completed chunk " + job.jobId + ": " + expectedMaster);
         const priorWarnings = (result.calibrationWarnings || []).concat(result.integrationWarnings || []);
         for (let priorWarningIndex = 0; priorWarningIndex < priorWarnings.length; ++priorWarningIndex)
            console.warningln("<end><cbr>Retained warning: " + priorWarnings[priorWarningIndex]);
         for (let failureIndex = 0; failureIndex < result.registrationFailures.length; ++failureIndex)
            console.warningln("<end><cbr>Still quarantined: " + result.registrationFailures[failureIndex].inputPath);
      }
      return result;
   }

   function checkpointRunReport(path, report) {
      try {
         report.updatedUtc = (new Date()).toISOString();
         report.completedChunks = 0;
         report.reusedChunks = 0;
         report.registeredLights = 0;
         report.quarantinedLights = 0;report.reviewSkippedLights=0;
         for (let reportIndex = 0; reportIndex < report.chunks.length; ++reportIndex) {
            const chunkReport = report.chunks[reportIndex];report.reviewSkippedLights+=(chunkReport.reviewSkipped||[]).length;
            if(chunkReport.status==="QUALITY_EXCLUDED")report.quarantinedLights+=chunkReport.inputLights;
            if (chunkReport.status === "COMPLETE") {
               ++report.completedChunks;
               if (chunkReport.reusedCompletedMaster)
                  ++report.reusedChunks;
               report.registeredLights += chunkReport.registeredLights;
               report.quarantinedLights += chunkReport.registrationFailures.length;
            }
         }
         saveJson(path, report);
         if(betaRun)betaRun.summary=report;
         checkpointRunLog();
      } catch (reportError) {
         console.warningln("<end><cbr>Unable to save run timing report: " + String(reportError));
      }
   }

   function integrateCalibrationMaster(paths, outputPath, diagnosticsDirectory, normalization) {
      return integrateImages(
         uniqueSorted(paths), outputPath, diagnosticsDirectory,
         normalization, processEnum(ImageIntegration,"DontCare"), null);
   }

   function flatMasterRevision(c){
      const paths=c.flatPaths.concat(c.flatDarkPaths,c.biasPaths);
      const direct=(c.masterPaths||[]).filter(p=>paths.includes(p));
      return direct.length?stableHashText(JSON.stringify([paths,direct])):pathRevision(paths);
   }

   function buildCalibrationProducts(job, manifest, projectDirectory, jobDirectory, progressDialog, jobIndex) {
      const calibrationDirectory = projectOutputPath(projectDirectory, "calibration");
      const mastersDirectory = calibrationDirectory + "/masters";
      const workingDirectory = calibrationDirectory + "/working";
      const diagnosticsDirectory = logDirectory(projectDirectory,"internal/calibration");
      ensureDirectory(mastersDirectory);
      ensureDirectory(workingDirectory);
      ensureDirectory(diagnosticsDirectory);

      const inputs = job.calibrationInputs;
      const metadata = frameMap(manifest.frames);
      const exposureToken = safeKey(exposureKey(job.exposureSeconds));
      const filterToken = safeKey(job.filter);
      let warnings = [];

      if((inputs.problems||[]).length)throw Error(inputs.problems.join("; "));
      function directMaster(paths,label){
         const selected=paths.filter(p=>(inputs.masterPaths||[]).includes(p));
         if(!selected.length)return "";
         if(paths.length!==1||!(metadata[selected[0].toLowerCase()]||{}).isMaster)throw Error("Invalid master assignment for "+label);
         const actual=resolveInputPath(selected[0]);
         console.noteln("Direct master "+label+": "+actual);
         return actual;
      }
      const suppliedCalibration=inputs.darkPaths.concat(inputs.flatPaths,inputs.flatDarkPaths,inputs.biasPaths);
      if(suppliedCalibration.length && job.lightPaths.concat(suppliedCalibration).some(function(path){
         const frame=metadata[canonicalPath(path).toLowerCase()] || metadata[path];
         return !frame || frame.gain===null || frame.gain===undefined || frame.offset===null || frame.offset===undefined;
      }))warnings.push("Some gain/offset headers are missing or from an older saved project. Verify calibration settings manually; fresh FITS imports read these fields.");

      writeJobState(jobDirectory, job, "BUILD_CALIBRATION_MASTERS", "RUNNING", {
         calibrationPolicy: "USE_AVAILABLE_AND_WARN"
      });
      if (progressDialog)
         progressDialog.updateOperation(jobIndex, "Calibration masters", 0, 1, "Checking available calibration data");

      let masterDarkPath = directMaster(inputs.darkPaths,"dark");
      if (!masterDarkPath && inputs.darkPaths.length >= 3) {
         if (progressDialog)
            progressDialog.updateOperation(jobIndex, "Calibration masters", 0, 1, "Integrating master dark");
         const darkRevision = pathRevision(inputs.darkPaths);
         masterDarkPath = mastersDirectory + "/master_dark_" + exposureToken + "s_" + darkRevision + ".xisf";
         integrateCalibrationMaster(
            inputs.darkPaths, masterDarkPath, diagnosticsDirectory + "/dark_" + exposureToken,
            processEnum(ImageIntegration,"NoNormalization"));
      } else if (!masterDarkPath){
         warnings.push(inputs.darkPaths.length === 0 ?
            "No matching darks; dark calibration skipped" :
            "Fewer than three matching darks; dark calibration skipped");
      }

      let masterBiasPath = directMaster(inputs.biasPaths,"bias");
      if (!masterBiasPath && inputs.biasPaths.length >= 3) {
         if (progressDialog)
            progressDialog.updateOperation(jobIndex, "Calibration masters", 0, 1, "Integrating master bias");
         const biasRevision = pathRevision(inputs.biasPaths);
         masterBiasPath = mastersDirectory + "/master_bias_" + biasRevision + ".xisf";
         integrateCalibrationMaster(
            inputs.biasPaths, masterBiasPath, diagnosticsDirectory + "/bias",
            processEnum(ImageIntegration,"NoNormalization"));
      } else if (!masterBiasPath && inputs.biasPaths.length > 0) {
         warnings.push("Fewer than three biases; bias calibration skipped");
      }

      let flatDarkPathsByExposure = {};
      for (let flatDarkIndex = 0; flatDarkIndex < inputs.flatDarkPaths.length; ++flatDarkIndex) {
         const flatDarkPath = inputs.flatDarkPaths[flatDarkIndex];
         const flatDarkFrame = metadata[flatDarkPath.toLowerCase()];
         if (flatDarkFrame === undefined)
            continue;
         const key = exposureKey(flatDarkFrame.exposureSeconds);
         if (flatDarkPathsByExposure[key] === undefined)
            flatDarkPathsByExposure[key] = [];
         flatDarkPathsByExposure[key].push(flatDarkPath);
      }

      let masterFlatDarkByExposure = {};
      const flatDarkExposureKeys = Object.keys(flatDarkPathsByExposure).sort();
      for (let flatDarkGroupIndex = 0; flatDarkGroupIndex < flatDarkExposureKeys.length; ++flatDarkGroupIndex) {
         const flatDarkExposureKey = flatDarkExposureKeys[flatDarkGroupIndex];
         const supplied=directMaster(flatDarkPathsByExposure[flatDarkExposureKey],"dark for flats");
         if(supplied){masterFlatDarkByExposure[flatDarkExposureKey]=supplied;continue;}
         if (flatDarkPathsByExposure[flatDarkExposureKey].length < 3) {
            warnings.push("Fewer than three flat-darks at " + flatDarkExposureKey + " s; that flat-dark master was skipped");
            continue;
         }
         const flatDarkRevision = pathRevision(flatDarkPathsByExposure[flatDarkExposureKey]);
         if (progressDialog)
            progressDialog.updateOperation(
               jobIndex, "Calibration masters", flatDarkGroupIndex, flatDarkExposureKeys.length,
               "Integrating flat-dark at " + flatDarkExposureKey + " s");
         const flatDarkMasterPath = mastersDirectory + "/master_flatdark_" + safeKey(flatDarkExposureKey) +
            "s_" + flatDarkRevision + ".xisf";
         masterFlatDarkByExposure[flatDarkExposureKey] = integrateCalibrationMaster(
            flatDarkPathsByExposure[flatDarkExposureKey], flatDarkMasterPath,
            diagnosticsDirectory + "/flatdark_" + safeKey(flatDarkExposureKey),
            processEnum(ImageIntegration,"NoNormalization"));
      }

      let calibratedFlatPaths = [];
      let masterFlatPath = directMaster(inputs.flatPaths,"flat");
      if (!masterFlatPath && inputs.flatPaths.length >= 3) {
         let flatsCanBeCalibrated = true;
         for (let flatValidationIndex = 0; flatValidationIndex < inputs.flatPaths.length; ++flatValidationIndex) {
            const validationFlat = metadata[inputs.flatPaths[flatValidationIndex].toLowerCase()];
            if (validationFlat === undefined)
               throw new Error("Missing manifest metadata for flat: " + inputs.flatPaths[flatValidationIndex]);
            const validationExposureKey = exposureKey(validationFlat.exposureSeconds);
            if ((masterFlatDarkByExposure[validationExposureKey] || "").length === 0 && masterBiasPath.length === 0) {
               flatsCanBeCalibrated = false;
               break;
            }
         }

         if (flatsCanBeCalibrated) {
            const flatCalibrationRevision = flatMasterRevision(inputs);
            masterFlatPath = mastersDirectory + "/master_flat_" + filterToken + "_" + flatCalibrationRevision + ".xisf";
            if(fileExists(masterFlatPath)){
               const header=betaHeader(masterFlatPath);
               if(!(header.width>0&&header.height>0))throw Error("Unreadable cached master flat: "+masterFlatPath);
               console.noteln("Reusing revision-matched master flat; skipping individual flat calibration: "+masterFlatPath);
            }else{
            const flatWorkingDirectory = workingDirectory + "/flats_" + filterToken + "_" + flatCalibrationRevision;
            calibratedFlatPaths=calibrateFlatGroups(inputs.flatPaths,flatWorkingDirectory,metadata,masterBiasPath,masterFlatDarkByExposure,function(current,total,detail){
               if(progressDialog)progressDialog.updateOperation(jobIndex,"Calibrating flats",current,total,detail);
            });
            integrateCalibrationMaster(
               calibratedFlatPaths, masterFlatPath, diagnosticsDirectory + "/flat_" + filterToken,
               processEnum(ImageIntegration,"Multiplicative"));
            }
         } else {
            warnings.push("Flats lack a usable flat-dark or bias master; flat calibration skipped");
         }
      } else if (!masterFlatPath){
         warnings.push(inputs.flatPaths.length === 0 ?
            "No matching flats; flat calibration skipped" :
            "Fewer than three matching flats; flat calibration skipped");
      }

      let calibrationMode = "NONE";
      if (masterDarkPath.length > 0 && masterFlatPath.length > 0)
         calibrationMode = "FULL";
      else if (masterDarkPath.length > 0 || masterFlatPath.length > 0 || masterBiasPath.length > 0)
         calibrationMode = "PARTIAL";

      const products = {
         calibrationMode: calibrationMode,
         masterDarkPath: masterDarkPath,
         masterFlatPath: masterFlatPath,
         masterBiasPath: masterBiasPath,
         masterFlatDarkPaths: masterFlatDarkByExposure,
         warnings: warnings,
         calibrationInputKey: pathListKey(inputs.darkPaths.concat(inputs.flatPaths, inputs.flatDarkPaths, inputs.biasPaths))
      };
      writeJobState(jobDirectory, job, "BUILD_CALIBRATION_MASTERS", "COMPLETE", products);
      if (progressDialog)
         progressDialog.updateOperation(jobIndex, "Calibration masters", 1, 1, "Complete — mode " + calibrationMode);
      return products;
   }

   function panelAuditPatch(im,cx,cy,size){
      const n=Math.min(size,im.width,im.height);
      const x=Math.max(0,Math.min(im.width-n,Math.round(cx*im.width-n/2)));
      const y=Math.max(0,Math.min(im.height-n,Math.round(cy*im.height-n/2)));
      const data=readImageSamples(im,new Rect(x,y,x+n,y+n),0);
      let missing=0,checked=0;
      for(let i=0;i<data.length;i+=19){checked++;if(!isFinite(data[i])||data[i]===0)missing++;}
      const usable=missing/Math.max(1,checked)<.06;
      return {data:data,size:n,x:x,y:y,stars:usable?blockStars(data,n,n):[],usable:usable};
   }
   function focusProfileStars(patch){
      return patch.stars.filter(s=>!patch.stars.some(t=>s!==t&&Math.hypot(s.x-t.x,s.y-t.y)<28))
         .map(function(s){const p=referenceStarProfile(patch.data,patch.size,patch.size,s);return p?{x:s.x,y:s.y}:null;}).filter(Boolean);
   }
   function panelFocusCrop(im){
      const centers=[[.5,.5],[.30,.32],[.70,.32],[.30,.68],[.70,.68]];
      let best=null;
      for(const size of [768,1152]){
         for(const c of centers){
            const p=panelAuditPatch(im,c[0],c[1],size),stars=focusProfileStars(p);
            if(!best||stars.length>best.stars.length)best={cx:c[0],cy:c[1],size:size,stars:stars,x:p.x,y:p.y,pixels:p.size};
            if(stars.length>=40){best.stars=best.stars.slice(0,120);return best;}
         }
      }
      if(best)best.stars=best.stars.slice(0,120);
      return best;
   }
   function panelFocusWidths(im,crop){
      if(!crop||crop.stars.length<25)return [];
      const p=panelAuditPatch(im,crop.cx,crop.cy,crop.size);
      return crop.stars.map(function(s){
         const hits=p.stars.filter(t=>Math.hypot(s.x-t.x,s.y-t.y)<=3);
         if(hits.length!==1)return null;
         const t=hits[0];
         if(p.stars.some(u=>u!==t&&Math.hypot(u.x-t.x,u.y-t.y)<28))return null;
         const profile=referenceStarProfile(p.data,p.size,p.size,t);
         return profile?2.35482*profile.radius/Math.sqrt(2):null;
      });
   }
   function panelAuditFlags(rows){
      const flags=[];
      const count=rows.length,focusCount=rows.reduce((n,r)=>Math.max(n,r.widths.length),0),baseline=[];
      for(let i=0;i<focusCount;i++){
         const v=rows.map(r=>r.widths[i]).filter(x=>x>0);
         baseline.push(v.length>=3?numericMedian(v):null);
      }
      rows.forEach(r=>{
         const ratios=[],values=[],base=[];
         baseline.forEach((b,i)=>{if(b&&r.widths[i]>0){values.push(r.widths[i]);base.push(b);ratios.push(r.widths[i]/b);}});
         r.focus={stars:ratios.length,fwhm:ratios.length>=25?numericMedian(values):null,ratio:ratios.length>=25?numericMedian(ratios):null,baseline:ratios.length>=25?numericMedian(base):null};
      });
      const measured=rows.filter(r=>r.focus.ratio!==null),scatter=measured.length>=4?robustSigma(measured.map(r=>r.focus.ratio)):0;
      rows.forEach(function(r){
         const reasons=[],f=r.focus;
         if(measured.length>=4&&f.ratio>=Math.max(1.30,1+3*scatter)&&f.fwhm-f.baseline>=.60)
            reasons.push("Possible soft focus: FWHM "+f.fwhm.toFixed(2)+" px vs "+f.baseline.toFixed(2)+" px for the same "+f.stars+" stars.");
         if(count>=4){
            const peers=rows.filter(q=>q!==r),ratios=[];
            r.regions.forEach(function(n,k){
               const v=peers.map(q=>q.regions[k]).filter(x=>x!==null).sort((a,b)=>a-b);
               const upper=v[Math.ceil(.75*(v.length-1))];
               ratios.push(n!==null&&v.length>=3&&upper>=6?n/upper:null);
            });
            const usable=ratios.filter(x=>x!==null).sort((a,b)=>a-b);
            const throughput=usable.length>=12?usable[Math.floor(.70*(usable.length-1))]:0;
            const low=[],healthy=[];
            if(throughput>=.5)ratios.forEach(function(x,k){if(x===null)return;
               if(x<=.35*throughput)low.push(k);
               if(x>=.75*throughput)healthy.push(k);
            });
            // Two severe samples must share an edge. Previously a single
            // low cell beside a moderately weak one could flag an entire light.
            const adjacent=low.filter(k=>low.some(j=>Math.abs(k%7-j%7)+Math.abs(Math.floor(k/7)-Math.floor(j/7))===1));
            r.obstruction={severeCells:low.length,localizedRegions:adjacent.map(k=>[Math.floor(k/7)+1,k%7+1]),healthyRegions:healthy.length,typicalRetention:throughput};
            if(adjacent.length&&healthy.length>=8)
               reasons.push("Possible tree or local obstruction: clustered star loss at grid row/column "+r.obstruction.localizedRegions.map(rc=>rc.join("/")).join(", ")+" (top-left is 1/1); "+healthy.length+" other regions look normal.");
         }
         if(reasons.length)flags.push({inputPath:r.source,reason:reasons.join(" "),cells:r.obstruction&&r.obstruction.healthyRegions>=8?r.obstruction.localizedRegions:[]});
      });
      return flags;
   }
   function auditRegisteredPanel(paths,sources,reference,directory,progress,repair){
      const marker=directory+"/prestack-quality.json";
      const signature=JSON.stringify({recipe:"SAME_STAR_FWHM_AND_7X7_OBSTRUCTION_1",paths:paths,sources:sources,reference:reference});
      try{if(fileExists(marker)){const prior=readJson(marker);if(prior.signature===signature&&Array.isArray(prior.rows)&&prior.rows.length===paths.length&&
         prior.rows.every((row,i)=>row.source===sources[i]&&Array.isArray(row.widths)&&row.regions.length===49)){
         // Re-evaluate the inexpensive decisions from the original measurements.
         prior.flags=panelAuditFlags(prior.rows);return prior;
      }}}catch(e){}
      function inspect(index,measure){
         const path=paths[index];
         resourceGuardAllocation("Pre-stack quality",resourceGeometry([path]).imageBytes*2+256*1024*1024);
         let windows=[];
         try{
            for(let attempt=0;attempt<2;++attempt){
               try{
                  windows=ImageWindow.open(path);
                  if(!windows||windows.length!==1)throw Error("Expected one registered image: "+path);
                  break;
               }catch(e){
                  if(attempt||!repair)throw e;
                  (windows||[]).forEach(w=>{if(!w.isNull)w.forceClose();});windows=[];
                  repair(index,e);
               }
            }
            return measure(windows[0].mainView.image);}
         finally{(windows||[]).forEach(w=>{if(!w.isNull)w.forceClose();});}
      }
      const crop=inspect(reference,panelFocusCrop),rows=[];
      paths.forEach(function(path,i){
         if(progress)progress(i+1,paths.length,displayFileName(sources[i]));
         if(betaCancelRequested)throw Error("User canceled the pre-stack quality check.");
         rows.push(inspect(i,function(im){
            const widths=panelFocusWidths(im,crop),regions=[];
            for(let y=0;y<7;y++)for(let x=0;x<7;x++){
               const p=panelAuditPatch(im,.05+.90*x/6,.05+.90*y/6,384);
               regions.push(p.usable?p.stars.length:null);
            }
            return {source:sources[i],widths:widths,regions:regions};
         }));
      });
      const flags=panelAuditFlags(rows),audit={signature:signature,crop:crop,rows:rows,flags:flags};
      saveJson(marker,audit);return audit;
   }

   function prepareBatch(job,manifest,projectDirectory,jobDirectory,progressDialog,jobIndex,timer){
         const calibratedDirectory=jobDirectory+"/calibrated";
         ensureDirectory(calibratedDirectory);
         timer.start("BUILD_CALIBRATION_MASTERS");
         const calibration = buildCalibrationProducts(
            job, manifest, projectDirectory, jobDirectory, progressDialog, jobIndex);

         calibration.cfaPattern=job.cfaPattern;
         timer.start("CALIBRATE_LIGHTS");
         let calibratedPaths = [];
         const hasLightCalibration = calibration.masterDarkPath.length > 0 ||
            calibration.masterFlatPath.length > 0 || calibration.masterBiasPath.length > 0;
         if (hasLightCalibration) {
            writeJobState(jobDirectory, job, "CALIBRATE", "RUNNING", {
               calibrationMode: calibration.calibrationMode
            });
            calibratedPaths = calibrateLightBatch(job.lightPaths,calibratedDirectory,calibration,function(current,total,detail){
               if(progressDialog)progressDialog.updateOperation(jobIndex,"Batch calibrating lights",current,total,detail);
            });
            if (progressDialog)
               progressDialog.updateOperation(jobIndex, "Calibrating lights", job.lightPaths.length, job.lightPaths.length, "Complete");
            writeJobState(jobDirectory, job, "CALIBRATE", "COMPLETE", {
               calibrationMode: calibration.calibrationMode,
               calibratedPaths: calibratedPaths,
               warnings: calibration.warnings
            });
         } else {
            calibratedPaths = job.lightPaths.slice();
            writeJobState(jobDirectory, job, "CALIBRATE", "SKIPPED", {
               calibrationMode: "NONE",
               reason: "No usable calibration masters were supplied; raw lights continue to registration",
               lightPaths: calibratedPaths,
               warnings: calibration.warnings
            });
         }
         const preCosmeticPaths=job.cosmeticRecipe&&hasLightCalibration?calibratedPaths.slice():[];
         if(job.cosmeticRecipe){
            timer.start("COSMETIC_CORRECTION");
            writeJobState(jobDirectory,job,"COSMETIC_CORRECTION","RUNNING",{recipe:job.cosmeticRecipe});
            calibratedPaths=correctHotPixels(calibratedPaths,jobDirectory+"/cosmetic",function(n,total,detail){
               if(progressDialog)progressDialog.updateOperation(jobIndex,"Correcting hot pixels",n,total,detail);
            },job.cfaPattern);
            writeJobState(jobDirectory,job,"COSMETIC_CORRECTION","COMPLETE",{recipe:job.cosmeticRecipe,count:calibratedPaths.length});
         }
         return {calibration:calibration,calibratedPaths:calibratedPaths,preCosmeticPaths:preCosmeticPaths};
   }

   // Native Debayer once per exposure; stream each output plane into a mono XISF.
   function splitBayer(path,pattern,targets){
      const pending=targets.filter(t=>!fileExists(t.path));
      if(!pending.length)return;
      const source=ImageWindow.open(resolveInputPath(path));
      const before=windowIds();
      try{
         if(!source||source.length!==1)throw Error("Expected one CFA image: "+path);
         const p=new Debayer;
         p.bayerPattern=processEnum(Debayer,pattern);
         p.debayerMethod=processEnum(Debayer,"VNG");
         if("evaluateNoise" in p)p.evaluateNoise=false;
         if("showImages" in p)p.showImages=false;
         if(!p.executeOn(source[0].mainView,false))throw Error("Debayer failed: "+path);
         const colors=newWindows(before).filter(w=>w.mainView.image.numberOfChannels===3);
         if(colors.length!==1)throw Error("Debayer did not produce one RGB image: "+path);
         const image=colors[0].mainView.image,w=image.width,h=image.height;
         if(w!==source[0].mainView.image.width||h!==source[0].mainView.image.height)throw Error("Unexpected Debayer dimensions: "+path);
         pending.forEach(function(t){
            const mono=new ImageWindow(w,h,1,32,true,false,uniqueViewId("AH_OSC_"+t.channel));
            const tmp=t.path+".partial.xisf";
            try{
               mono.mainView.beginProcess(UndoFlag_NoSwapFile);
               try{
                  const keys=source[0].keywords.filter(k=>! /^(BAYERPAT|XBAYROFF|YBAYROFF|CFAPAT|FILTER|CHECKSUM|DATASUM|BSCALE|BZERO|BITPIX|SIMPLE|NAXIS[0-9]*)$/i.test(k.name));
                  keys.push(new FITSKeyword("FILTER","'"+t.channel+"'","AstroHog OSC channel"));
                  mono.keywords=keys;
                  for(let y=0;y<h;y+=128){
                     const rect=new Rect(0,y,w,Math.min(h,y+128));
                     writeImageSamples(mono.mainView.image,readImageSamples(image,rect,"RGB".indexOf(t.channel)),rect,0);
                  }
               }finally{mono.mainView.endProcess();}
               if(!mono.saveAs(tmp,false,false,true,false))throw Error("Cannot save "+tmp);
            }finally{mono.forceClose();}
            File.move(tmp,t.path);
         });
      }finally{
         newWindows(before).forEach(w=>w.forceClose());
         (source||[]).forEach(w=>w.forceClose());
      }
   }

   function prepareJobLights(job,manifest,root,dir,progress,index,timer){
      const c=job.calibrationInputs;
      if(!job.cfaPattern&&!c.sessions)return prepareBatch(job,manifest,root,dir,progress,index,timer);
      const prepared=new Map(),work=[],warnings=[],modes=[];
      if(job.cfaPattern&&!(["R","G","B"].includes(job.filter)))throw Error("Unexpected Bayer channel");
      if(c.sessions){
         const mapped=new Set();
         c.sessions.forEach(batch=>{
            batch.lightPaths.forEach(p=>{if(mapped.has(p))throw Error("Duplicate session assignment: "+p);mapped.add(p);});
            ["masterPaths","darkPaths","flatPaths","flatDarkPaths","biasPaths"].forEach(k=>{
               if(batch.inputs[k].some(p=>!c[k].includes(p)))throw Error("Invalid session master mapping; rebuild plan.");
            });
         });
      }
      const sessions=c.sessions||[{lightPaths:job.lightPaths,inputs:c}];
      const wanted=new Set(job.lightPaths);
      const channels=job.cfaPattern?includedIntegrationJobs(manifest).filter(j=>j.cfaPattern===job.cfaPattern&&j.jobId.slice(1)===job.jobId.slice(1)).map(j=>j.filter):[];
      sessions.forEach(function(batch){
         const paths=batch.lightPaths.filter(p=>wanted.has(p));
         if(!paths.length)return;
         const key=stableHashText(JSON.stringify(["PREP1",PROCESSING_COMPATIBILITY_VERSION,paths,batch.inputs,job.cfaPattern,job.cosmeticRecipe]));
         const base=projectOutputPath(root,"wbpp/preparation/"+key);
         ensureDirectory(base);
         const part=Object.assign({},job,{lightPaths:paths,lightFrames:paths.length,calibrationInputs:batch.inputs,filter:job.acquisitionFilter||job.filter});
         console.noteln(job.jobId+" — "+sessionKey(paths[0])+": "+paths.length+" lights; "+JSON.stringify(batch.inputs.masterPaths));
         const result=prepareBatch(part,manifest,root,base,progress,index,timer);
         warnings.push(...result.calibration.warnings);modes.push(result.calibration.calibrationMode);
         work.push(...result.preCosmeticPaths);
         if(job.cfaPattern)timer.start("DEBAYER_RGB");
         result.calibratedPaths.forEach(function(path,i){
            if(!samePath(path,paths[i]))work.push(path);
            if(!job.cfaPattern){prepared.set(paths[i],path);return;}
            const targets=channels.map(channel=>({channel:channel,path:base+"/OSC_"+key+"_"+(i+1)+"_"+channel+".xisf"}));
            splitBayer(path,job.cfaPattern,targets);
            const output=targets.find(t=>t.channel===job.filter).path;
            prepared.set(paths[i],output);work.push(output);
            if(progress)progress.updateOperation(index,"Bayer to RGB",prepared.size,wanted.size,displayFileName(paths[i]));
            processEvents();
         });
      });
      if(wanted.size!==prepared.size)throw Error("Missing session mapping. Rebuild the plan.");
      return {calibration:{warnings:Array.from(new Set(warnings)),calibrationMode:Array.from(new Set(modes)).join("+")},
         calibratedPaths:job.lightPaths.map(p=>prepared.get(p)),preCosmeticPaths:[],preparationFiles:work};
   }

   function* executeIntegrationJob(job, manifest, projectDirectory, useLocalNormalization, progressDialog, jobIndex, reviewQuality) {
      useLocalNormalization=useLocalNormalization && job.localNormalizationOverride!==false;
      const integrationAudit=job.integrationRepairRecipe==="PROFILE_REFERENCE_LN_REJECTION_COMPARE_1";
      let revisionToken = jobRevisionToken(job, useLocalNormalization);
      let jobDirectory = projectOutputPath(projectDirectory, job.outputSubdirectory + "/revisions/" + revisionToken);
      const calibratedDirectory = jobDirectory + "/calibrated";
      const registeredDirectory = jobDirectory + "/registered";
      let normalizationDirectory = jobDirectory + "/normalization";
      let diagnosticsDirectory = chunkLogDirectory(projectDirectory,job,revisionToken);
      let masterDirectory = jobDirectory + "/master";
      const timer = new StageTimer(job.jobId);
      ensureDirectory(jobDirectory);
      ensureDirectory(calibratedDirectory);
      ensureDirectory(registeredDirectory);
      ensureDirectory(normalizationDirectory);
      ensureDirectory(diagnosticsDirectory);
      ensureDirectory(masterDirectory);

      try {
         timer.start("CHECK_COMPLETED_CHUNK");
         const completedResult = completedJobResult(job, jobDirectory, revisionToken);
         if (completedResult !== null) {
            timer.finish("REUSED");
            completedResult.currentRunTimings = timer.entries;
            if(completedResult.integrationAudit)console.noteln("<end><cbr>INTEGRATION CONTROL COMPARISON (reused) "+job.jobId+": "+JSON.stringify(completedResult.integrationAudit));
            if (progressDialog)
               progressDialog.updateOperation(jobIndex, "Reusing completed chunk", 1, 1, "Panel master header checked");
            return completedResult;
         }
         const prepared=prepareJobLights(job,manifest,projectDirectory,jobDirectory,progressDialog,jobIndex,timer);
         const calibration=prepared.calibration,preCosmeticPaths=prepared.preCosmeticPaths;
         let calibratedPaths=prepared.calibratedPaths;
         timer.start("MEASURE_REFERENCE");
         writeJobState(jobDirectory, job, "MEASURE_REFERENCE", "RUNNING", {});
         const qualityRejected=[];
         let referencePath;
         try{referencePath=selectFastRegistrationReference(calibratedPaths, registeredDirectory, function (current, total, detail) {
            if (progressDialog)
               progressDialog.updateOperation(jobIndex, "Selecting registration reference", current, total, detail);
         },integrationAudit,qualityRejected);}catch(e){
            if(Array.isArray(e.qualityRejected))e.qualityRejected=e.qualityRejected.map(function(f){
               const i=calibratedPaths.findIndex(p=>samePath(p,f.inputPath));
               return i>=0?Object.assign({},f,{inputPath:job.lightPaths[i]}):f;
            });
            throw e;
         }
         writeJobState(jobDirectory, job, "MEASURE_REFERENCE", "COMPLETE", { referencePath: referencePath });

         if(blinkSession&&blinkSession.tryFlagged&&qualityRejected.length){
            console.noteln(job.jobId+": trying "+qualityRejected.length+" low-star light(s) in registration.");
            qualityRejected.length=0;
         }
         timer.start("REGISTER");
         writeJobState(jobDirectory, job, "REGISTER", "RUNNING", { referencePath: referencePath });
         let registrationResult;try{registrationResult = registerImagesWithCache(
            calibratedPaths.filter(p=>!qualityRejected.some(f=>samePath(f.inputPath,p))), referencePath, registeredDirectory, progressDialog, jobIndex);
         }catch(e){
            if(e.geometryExclusion)e.qualityRejected=e.qualityRejected.concat(qualityRejected).map(function(f){
               const idx=calibratedPaths.findIndex(p=>samePath(p,f.inputPath));
               return idx>=0?Object.assign({},f,{inputPath:job.lightPaths[idx]}):f;
            });
            throw e;
         }
         registrationResult.failures=registrationResult.failures.concat(qualityRejected);
         referencePath = registrationResult.referencePath;
         let registeredPaths = registrationResult.registeredPaths;
         const reviewSkipped=[];
         if(integrationAudit && registeredPaths.length<3)throw new Error("Integration comparison requires at least three successfully registered lights; got "+registeredPaths.length+". Existing completed chunks were kept.");
         writeJobState(jobDirectory, job,
            registrationResult.failures.length > 0 ? "REGISTER_WITH_QUARANTINE" : "REGISTER",
            registrationResult.failures.length > 0 ? "COMPLETE_WITH_WARNINGS" : "COMPLETE", {
            referencePath: referencePath,
            registeredPaths: registeredPaths,
            failures: registrationResult.failures,
            usedBatchMode: registrationResult.usedBatchMode
         });
         let qualityAudit=null;
         if(registeredPaths.length>=4){
            timer.start("PRESTACK_QUALITY");
            const failed=new Set(registrationResult.failures.map(f=>reportFrameKey(f.inputPath)));
            const indices=calibratedPaths.map((p,i)=>[p,i]).filter(entry=>!failed.has(reportFrameKey(entry[0])));
            if(indices.length===registeredPaths.length){
               const reference=Math.max(0,indices.findIndex(entry=>samePath(entry[0],referencePath)));
               qualityAudit=auditRegisteredPanel(registeredPaths,indices.map(entry=>job.lightPaths[entry[1]]),reference,diagnosticsDirectory,function(n,total,label){
                  if(progressDialog)progressDialog.updateOperation(jobIndex,"Pre-stack focus and obstruction",n,total,label);
               },registrationResult.repairUnreadable);
               console.noteln("Pre-stack quality "+job.jobId+": "+qualityAudit.crop.stars.length+" reference stars; "+qualityAudit.flags.length+" review candidate(s).");
               qualityAudit.rows.forEach(r=>console.noteln("Pre-stack frame: "+r.source+" "+JSON.stringify({focus:r.focus,obstruction:r.obstruction})));
               qualityAudit.flags.forEach(f=>console.warningln("PRESTACK REVIEW: "+f.inputPath+" — "+f.reason));
               if(qualityAudit.crop.stars.length<25)console.warningln("FWHM comparison unavailable: fewer than 25 usable reference stars in a common crop.");
               qualityAudit.flags.forEach(function(f){
                  const k=qualityAudit.rows.findIndex(row=>row.source===f.inputPath);
                  if(k>=0)f.registeredPath=registeredPaths[k];
               });
               const pending=qualityAudit.flags.filter(f=>!blinkSession||!blinkSession.kept.has(reportFrameKey(f.inputPath)));
               if(pending.length&&blinkSession&&blinkSession.tryFlagged){
                  console.noteln(job.jobId+": keeping "+pending.length+" flagged registered light(s) by request.");
                  pending.forEach(f=>blinkSession.kept.add(reportFrameKey(f.inputPath)));
               }else if(pending.length&&reviewQuality){
                  const beforeReview=Date.now();
                  const priorStage=betaRun&&betaRun.currentOperation?betaRun.currentOperation.stage:job.jobId+"/PRESTACK_QUALITY";
                  let answer;
                  try{betaOperation(job.jobId+"/BLINK_REVIEW",pending.length+" flagged");answer=reviewQuality(pending);
                     if(answer&&answer.defer){
                        const parked=Date.now();
                        answer=yield answer.task;
                        timer.startedAt+=Date.now()-parked;
                     }
                     while(answer&&answer.applyEdits)answer=answer.applyEdits();}
                  finally{
                     console.noteln("Blink review time "+job.jobId+": "+formatDuration(Date.now()-beforeReview));
                     betaOperation(priorStage,"Review returned");
                  }
                  if(answer===true){
                     const stop=Error("Saved new plan from pre-stack review.");stop.prestackReviewUpdated=true;throw stop;
                  }
                  if(answer&&answer.skip&&answer.skip.length){
                     const selected=blinkFilterRegistered(registeredPaths,indices,job.lightPaths,pending,answer.skip);
                     registeredPaths=selected.paths;
                     selected.removed.forEach(p=>reviewSkipped.push(p));
                     if(!registeredPaths.length){
                        const empty=Error("All registered lights skipped this run in Blink.");
                        empty.blinkWithheld=true;empty.skipped=reviewSkipped;throw empty;
                     }
                     // Never put a reduced stack or its normalization files in the
                     // ordinary revision. Reuse the calibrated/registered pixels.
                     blinkSession.revisions.set(job.jobId,"BLINK_SKIP="+JSON.stringify([reviewSkipped,registeredPaths])+"|");
                     revisionToken=jobRevisionToken(job,useLocalNormalization);
                     jobDirectory=projectOutputPath(projectDirectory,job.outputSubdirectory+"/revisions/"+revisionToken);
                     normalizationDirectory=jobDirectory+"/normalization";masterDirectory=jobDirectory+"/master";diagnosticsDirectory=chunkLogDirectory(projectDirectory,job,revisionToken);
                     [jobDirectory,normalizationDirectory,masterDirectory,diagnosticsDirectory].forEach(p=>ensureDirectory(p));
                     console.warningln("Blink: "+job.jobId+" using "+registeredPaths.length+" registered lights; skipped this run: "+reviewSkipped.join(", "));
                     if(integrationAudit&&registeredPaths.length<3)throw Error("Integration comparison needs three registered lights after review.");
                  }
               }
            }else console.warningln("Pre-stack quality skipped: registered files could not be mapped safely to original lights.");
         }else console.noteln("Pre-stack outlier comparison unavailable: fewer than four registered lights.");
         let localNormalizationPaths = null, normalizationWarning = "";
         let preliminaryMasterPath = "";
         if ((useLocalNormalization || integrationAudit) && registeredPaths.length >= 3) {
            timer.start("PRELIMINARY_INTEGRATION");
            writeJobState(jobDirectory, job, "LOCAL_NORMALIZE", "RUNNING", {});
            preliminaryMasterPath = masterDirectory + "/preliminary_" + safeKey(job.jobId) + ".xisf";
            if (progressDialog)
               progressDialog.updateOperation(jobIndex, "LocalNormalization", 0, registeredPaths.length + 1, "Building preliminary master");
            if(integrationAudit && !fileExists(preliminaryMasterPath))runImageIntegration(registeredPaths,preliminaryMasterPath,diagnosticsDirectory+"/preliminary",
               processEnum(ImageIntegration,"AdditiveWithScaling"),processEnum(ImageIntegration,"NoiseEvaluation"),null,false,true);
            else integratePreliminaryMaster(
               registeredPaths, preliminaryMasterPath, diagnosticsDirectory + "/preliminary");
            timer.start("LOCAL_NORMALIZATION");
            if (progressDialog)
               progressDialog.updateOperation(
                  jobIndex, "LocalNormalization", 1, registeredPaths.length + 1,
                  "Generating XNML for " + String(registeredPaths.length) + " frames in memory-bounded batches");
            try {
               localNormalizationPaths = localNormalizeBatch(registeredPaths, preliminaryMasterPath, normalizationDirectory);
            } catch (e) {
               if (!e.astroHogLocalScaleFailure || integrationAudit) throw e;
               normalizationWarning = "LocalNormalization: "+e.message+". Using global additive normalization with scaling for all "+
                  registeredPaths.length+" registered lights in "+job.jobId+"; no XNML used. Inspect this panel for residual background differences.";
               console.warningln("<end><cbr>"+normalizationWarning);
               checkpointRunLog(true);
            }
            if (progressDialog)
               progressDialog.updateOperation(
                  jobIndex, "LocalNormalization", registeredPaths.length + 1, registeredPaths.length + 1, normalizationWarning ? "Global normalization fallback" : "Complete");
            writeJobState(jobDirectory, job, "LOCAL_NORMALIZE", normalizationWarning ? "COMPLETE_WITH_WARNINGS" : "COMPLETE", {
               warning: normalizationWarning,
               referencePath: preliminaryMasterPath,
               normalizationDataPaths: localNormalizationPaths
            });
         } else {
            timer.finish("COMPLETE");
            if (progressDialog)
               progressDialog.updateOperation(
                  jobIndex, "LocalNormalization", 1, 1,
                  useLocalNormalization ? "Skipped — fewer than three registered frames" : "Skipped — disabled");
            writeJobState(jobDirectory, job, "LOCAL_NORMALIZE", "SKIPPED", {
               reason: useLocalNormalization ? "Fewer than three registered frames" : "Disabled by user"
            });
         }
         let auditLocalMaster="";
         if(integrationAudit && registeredPaths.length>=3){
            timer.start("CONTROL_LOCAL_NORMALIZATION_INTEGRATION");
            auditLocalMaster=masterDirectory+"/control_LN_rejection_"+safeKey(job.jobId)+".xisf";
            integrateImages(registeredPaths,auditLocalMaster,diagnosticsDirectory+"/control_LN",
               processEnum(ImageIntegration,"AdditiveWithScaling"),processEnum(ImageIntegration,"NoiseEvaluation"),localNormalizationPaths);
         }
         timer.start("FINAL_INTEGRATION");
         const integrationMethod = smallStackMethod(registeredPaths.length);
         let integrationWarnings = normalizationWarning ? [normalizationWarning] : [];
         if(reviewSkipped.length)integrationWarnings.push("Skipped "+reviewSkipped.length+" undecided light(s) this run after Blink timeout.");
         if(integrationAudit)integrationWarnings.push("Diagnostic rebuild: shape-aware reference; final test master uses global normalization. LocalNormalization/rejection controls are retained for verification.");
         if (integrationMethod === "SINGLE_FRAME_PROMOTION")
            integrationWarnings.push("Only one registered light was available; the frame was promoted without averaging or pixel rejection");
         else if (integrationMethod === "TWO_FRAME_EQUAL_AVERAGE")
            integrationWarnings.push("Only two registered lights were available; an equal-weight average was created without pixel rejection");
         else if (registeredPaths.length < 8)
            integrationWarnings.push("Small stack: inspect percentile rejection maps and the panel master before mosaic assembly");
         if (registrationResult.failures.length > 0)
            integrationWarnings.push(String(registrationResult.failures.length) + " light(s) could not be registered and were quarantined");
         writeJobState(jobDirectory, job, "INTEGRATE", "RUNNING", {
            integrationMethod: integrationMethod,
            warnings: integrationWarnings
         });
         const masterPath = masterDirectory + "/master_" + safeKey(job.jobId) + ".xisf";
         if (progressDialog)
            progressDialog.updateOperation(jobIndex, "Final integration", 0, 1, integrationMethod);
         integrateImages(
            registeredPaths, masterPath, diagnosticsDirectory + "/final",
            processEnum(ImageIntegration,"AdditiveWithScaling"),
            processEnum(ImageIntegration,"NoiseEvaluation"),
            useLocalNormalization?localNormalizationPaths:null);
         let auditSummary=null;
         if(integrationAudit && auditLocalMaster){
            auditSummary=compareIntegrationControls(preliminaryMasterPath,masterPath,auditLocalMaster);
            saveJson(diagnosticsDirectory+"/integration-controls.json",auditSummary);
            console.noteln("<end><cbr>INTEGRATION CONTROL COMPARISON "+job.jobId+": "+JSON.stringify(auditSummary));
            checkpointRunLog();
         }
         if (progressDialog)
            progressDialog.updateOperation(jobIndex, "Final integration", 1, 1, "Panel master written");
         timer.finish("COMPLETE");
         const result = {
            status: "COMPLETE",
            completedUtc: (new Date()).toISOString(),
            revisionToken: revisionToken,
            jobDirectory: jobDirectory,
            calibrationMode: calibration.calibrationMode,
            calibrationWarnings: calibration.warnings,
            integrationMethod: integrationMethod,
            integrationWarnings: integrationWarnings,
            referencePath: referencePath,
            cosmeticRecipe:job.cosmeticRecipe||"OFF",
            preparationFiles:prepared.preparationFiles||[],
            preCosmeticPaths:preCosmeticPaths,
            originalReferencePath: job.lightPaths[calibratedPaths.indexOf(referencePath)],
            calibratedPaths: calibratedPaths,
            registeredPaths: registeredPaths,
            registrationFailures: registrationResult.failures,
            reviewSkipped:reviewSkipped,
            preStackQualityFlags:qualityAudit?qualityAudit.flags:[],
            registrationBatchMode: registrationResult.usedBatchMode,
            localNormalizationPaths: localNormalizationPaths || [],
            preliminaryMasterPath: preliminaryMasterPath,
            integrationAudit: auditSummary,
            auditLocalMasterPath: auditLocalMaster,
            localNormalizationApplied: !!(useLocalNormalization && localNormalizationPaths && localNormalizationPaths.length === registeredPaths.length),
            masterPath: masterPath,
            reusedCompletedMaster: false,
            currentRunTimings: timer.entries,
            nextStage: "PANEL_ASTROMETRY"
         };
         writeJobState(jobDirectory, job, "INTEGRATE", "COMPLETE", result);
         checkpointRunLog();
         return result;
      } catch (error) {
         if(error.blinkWithheld){timer.finish("SKIPPED_THIS_RUN");throw error;}
         if(error.prestackReviewUpdated){timer.finish("REVIEW_UPDATED");throw error;}
         timer.finish(error.qualityRejected?"QUALITY_EXCLUDED":"FAILED");
         writeJobState(jobDirectory, job, "PROCESSING", error.qualityRejected?"QUALITY_EXCLUDED":"FAILED", {
            error: String(error), errorDetails:betaError(error), currentRunTimings: timer.entries
         });
         checkpointRunLog();
         throw error;
      }
   }

   function createCalibrationTree(parent) {
      const tree = new TreeBox(parent);
      tree.numberOfColumns = 9;
      tree.headerVisible = true;
      tree.rootDecoration = false;
      tree.alternateRowColor = true;
      tree.setHeaderText(0, "Session / light group");
      tree.setHeaderText(1, "Lights");
      tree.setHeaderText(2, "Darks");
      tree.setHeaderText(3, "Flats");
      tree.setHeaderText(4, "Darks for flats");
      tree.setHeaderText(5, "Biases");
      tree.setHeaderText(6, "Flat calibration");
      tree.setHeaderText(7, "Status");
      tree.setHeaderText(8, "Notes");
      tree.setColumnWidth(0, 180);
      tree.setColumnWidth(1, 55);
      tree.setColumnWidth(2, 55);
      tree.setColumnWidth(3, 55);
      tree.setColumnWidth(4, 75);
      tree.setColumnWidth(5, 55);
      tree.setColumnWidth(6, 100);
      tree.setColumnWidth(7, 85);
      tree.setColumnWidth(8, 360);
      return tree;
   }

   function integrationGroupKey(job) {
      return String(job.filter)+"|"+String(job.exposureSeconds)+"|"+pathListKey(job.lightPaths||[]);
   }
   function groupIsIncluded(manifest,job) {
      return (manifest.disabledFilters||[]).indexOf(job.filter)<0 && !(blinkSession&&blinkSession.withheld.has(job.jobId))&&
         (manifest.excludedGroupKeys||[]).indexOf(integrationGroupKey(job))<0;
   }
   function includedIntegrationJobs(manifest) {
      return (manifest.integrationPlan||[]).filter(function(job){return groupIsIncluded(manifest,job);});
   }
   function shallowGroupWarning(job,jobs) {
      const longer=jobs.some(function(other){return other.filter===job.filter && other.exposureSeconds>=4*job.exposureSeconds && other.exposureSeconds>job.exposureSeconds;});
      return job.lightPaths.length<=3 && job.exposureSeconds>0 && longer ?
         "REVIEW: shallow group ("+job.lightPaths.length+" x "+job.exposureSeconds+" s); longer exposures exist in this filter. Intentional short exposures may be useful." : "";
   }
   function setIntegrationGroupIncluded(dialog,job,included) {
      const key=integrationGroupKey(job),oldKeys=dialog.excludedGroupKeys||[];
      if((oldKeys.indexOf(key)<0)===included)return;
      const keys=oldKeys.filter(function(value){return value!==key;});
      if(!included)keys.push(key);
      if(JSON.stringify(keys)===JSON.stringify(oldKeys))return;
      if(dialog.currentManifest){
         const next=Object.assign({},dialog.currentManifest,{excludedGroupKeys:keys});
         saveJson(projectOutputPath(dialog.currentProjectDirectory,"astrohog-project.json"),next);
         dialog.currentManifest=next;
      }
      dialog.excludedGroupKeys=keys;
   }

   function createIntegrationTree(parent) {
      const tree = new TreeBox(parent);
      tree.numberOfColumns = 9;
      tree.headerVisible = true;
      tree.rootDecoration = false;
      tree.alternateRowColor = true;
      tree.setHeaderText(0, "Include / integration group");
      tree.setHeaderText(1, "Filter");
      tree.setHeaderText(2, "Exposure");
      tree.setHeaderText(3, "Lights");
      tree.setHeaderText(4, "Center RA");
      tree.setHeaderText(5, "Center Dec");
      tree.setHeaderText(6, "Calibration");
      tree.setHeaderText(7, "Status");
      tree.setHeaderText(8, "Next action");
      tree.setColumnWidth(0, 190);
      tree.setColumnWidth(1, 70);
      tree.setColumnWidth(2, 80);
      tree.setColumnWidth(3, 55);
      tree.setColumnWidth(4, 95);
      tree.setColumnWidth(5, 95);
      tree.setColumnWidth(6, 90);
      tree.setColumnWidth(7, 145);
      tree.setColumnWidth(8, 260);
      return tree;
   }

   function formatDuration(milliseconds) {
      const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      function twoDigits(value) { return value < 10 ? "0" + String(value) : String(value); }
      return (hours > 0 ? String(hours) + ":" : "") + twoDigits(minutes) + ":" + twoDigits(seconds);
   }

   let compactUI=false;
   try{const savedCompact=Settings.read("AstroHog/CompactUI",DataType_Boolean);if(Settings.lastReadOK)compactUI=!!savedCompact;}catch(e){}
   // Park at review boundaries only. No process is launched from a UI callback.
   // The suspended generators retain paths and measurements, never Blink windows.
   function ReviewQueue(monitor,keys){
      this.monitor=monitor;this.todo=keys.slice();this.pending=[];this.seq=0;
      this.busy=false;this.request=null;
      monitor.reviewQueue=this;
      if(betaRun&&!betaRun.reviewQueue)betaRun.reviewQueue=[];
      this.refresh();
   }
   ReviewQueue.prototype.refresh=function(){
      const m=this.monitor,unanswered=this.pending.filter(t=>!t.ready);
      m.reviewButton.enabled=!this.busy&&unanswered.length>0&&!m.monitorFinished;
      m.reviewButton.text="Review ("+unanswered.length+")";
      m.reviewButton.toolTip=unanswered.length?"Review pending items: "+unanswered.map(t=>t.label).join(", "):"No pending decisions";
   };
   ReviewQueue.prototype.ask=function(task,allowLater){
      if(this.busy||task.ready)return;
      this.busy=true;this.refresh();
      const rec=task.record,t=Date.now();
      try{
         const result=task.prompt(allowLater);
         rec.outcome=result&&result.defer?"pending":result===true?"approved":result&&result.applyEdits?"plan edit requested":
            result&&result.skip?"skip this run":result===false?"declined or unchanged":"unchanged";
         if(result&&result.defer){
            if(!allowLater)throw Error("Cannot defer with no other work.");
            rec.deferredUtc=new Date().toISOString();
            console.noteln("REVIEW WAITING: "+task.label+"; continuing independent work.");
         }else{
            task.ready=true;task.answer=result;task.order=++this.seq;
            rec.answeredUtc=new Date().toISOString();rec.responseMs=Date.now()-task.opened;
            console.noteln("REVIEW ANSWERED: "+task.label+" after "+formatDuration(rec.responseMs));
         }
      }finally{
         rec.dialogMs+=Date.now()-t;this.busy=false;this.refresh();
      }
   };
   ReviewQueue.prototype.offer=function(label,prompt){
      const task={label:label,prompt:prompt,opened:Date.now(),record:{label:label,openedUtc:new Date().toISOString(),dialogMs:0}};
      if(betaRun)betaRun.reviewQueue.push(task.record);
      this.ask(task,this.todo.length>0||this.pending.some(t=>t.ready));
      if(task.ready){task.record.resumedUtc=task.record.answeredUtc;return task.answer;}
      return {defer:true,task:task};
   };
   ReviewQueue.prototype.park=function(task,key,iterator,row,elapsed){
      task.key=key;task.iterator=iterator;task.row=row;task.elapsed=elapsed;
      task.parked=Date.now();this.pending.push(task);
      const m=this.monitor;
      m.activeJobIndex=-1;
      m.jobNodes[row].setText(2,"REVIEW");
      m.jobNodes[row].setText(3,"Waiting for decision — use Review");
      m.jobNodes[row].setText(4,formatDuration(elapsed));
      this.refresh();checkpointRunLog(true);
   };
   ReviewQueue.prototype.service=function(){
      if(this.busy||!this.request||betaCancelRequested)return;
      const task=this.request;this.request=null;
      if(!task.ready&&this.pending.indexOf(task)>=0)this.ask(task,true);
   };
   ReviewQueue.prototype.pick=function(){
      const list=this.pending.filter(t=>!t.ready);
      if(this.busy||!list.length||this.monitor.monitorFinished)return;
      let task=list[0];
      if(list.length>1){
         const dlg=new Dialog,choice=new ComboBox(dlg),ok=new PushButton(dlg);
         dlg.windowTitle="Pending reviews";list.forEach(t=>choice.addItem(t.label));choice.currentItem=0;
         ok.text="Review";ok.onClick=()=>dlg.done(StdDialogCode_Ok);
         dlg.sizer=new VerticalSizer;dlg.sizer.margin=8;dlg.sizer.add(choice);dlg.sizer.add(ok);
         if(dlg.execute()!==StdDialogCode_Ok)return;
         task=list[choice.currentItem];
      }
      this.request=task;this.monitor.reviewButton.text="Review queued";
   };
   ReviewQueue.prototype.next=function(){
      if(!this.todo.length&&!this.pending.length)return null;
      processEvents();this.service();
      if(betaCancelRequested)throw Error("User canceled while processing pending reviews.");
      let task=this.pending.filter(t=>t.ready).sort((a,b)=>a.order-b.order)[0];
      if(!task&&this.todo.length)return {key:this.todo.shift(),elapsed:0};
      if(!task){
         const first=this.pending[0];
         this.monitor.operation_Label.text="Waiting for review: "+first.label;
         this.ask(first,false);
         task=first;
         if(betaCancelRequested)throw Error("User canceled during review.");
      }
      this.pending.splice(this.pending.indexOf(task),1);
      task.record.resumedUtc=new Date().toISOString();task.record.parkedMs=Date.now()-task.parked;
      console.noteln("REVIEW RESUMED: "+task.label+"; parked "+formatDuration(task.record.parkedMs));
      this.refresh();
      return task;
   };

   function askForOmission(panels,coverage,later){
      const loss=coverage?coverage.estimatedLostPercent.toFixed(1)+"% of the "+panels[0].filter+" footprint before cropping":"unknown";
      const dlg=new Dialog,info=new Label(dlg),row=new HorizontalSizer,count=new Label(dlg),timer=new Timer;
      dlg.windowTitle="Isolated panels — "+panels[0].filter;
      info.text="No accepted stellar overlaps: "+panels.map(p=>p.jobId).join(", ")+
         "\nEstimated loss: "+loss+". The common crop may shrink further.\nContinue without these panels for this run only?";
      let result=false;
      function answer(value){timer.stop();result=value;dlg.done(StdDialogCode_Ok);}
      function button(label,value){const b=new PushButton(dlg);b.text=label;b.onClick=()=>answer(value);row.add(b);}
      row.spacing=6;row.addStretch();
      if(later)button("Review later",{defer:true});
      button("Withhold filter",false);button("Omit this run",true);
      dlg.sizer=new VerticalSizer;dlg.sizer.margin=12;dlg.sizer.spacing=10;
      dlg.sizer.add(info);dlg.sizer.add(count);dlg.sizer.add(row);
      const end=Date.now()+120000;
      function tick(){
         const seconds=Math.ceil((end-Date.now())/1000);
         count.text="Review will move to the monitor in "+Math.max(0,seconds)+" s.";
         if(seconds<=0)answer({defer:true});
      }
      timer.period=1;timer.periodic=true;timer.onTimeout=tick;
      if(later){tick();timer.start();}else count.text="No independent work remains. A decision is required.";
      try{dlg.adjustToContents();dlg.execute();return result;}finally{timer.stop();}
   }


   class ProcessingProgressDialog extends Dialog {
      constructor(jobs) {
         super();
      const self = this;
      this.windowTitle = SCRIPT_NAME + " — Processing Monitor";
      this.minWidth = compactUI?440:900;
      this.jobs = jobs;
      this.startedAt = (new Date()).getTime();
      this.jobStartedAt = [];
      this.activeJobIndex = -1;
      this.completedJobs = 0;
      this.monitorFinished = false;
      this.jobNodes = [];

      this.title_Label = new Label(this);
      this.title_Label.useRichText = true;
      this.title_Label.text = "<b>AstroHog processing plan</b>";

      this.summary_Label = new Label(this);
      this.summary_Label.text = "Completed: 0 / " + String(jobs.length) + " — Remaining: " + String(jobs.length);

      this.elapsed_Label = new Label(this);
      this.elapsed_Label.textAlignment = TextAlign_Right | TextAlign_VertCenter;
      this.elapsed_Label.text = "Elapsed: 00:00";

      this.header_Sizer = new HorizontalSizer;
      this.header_Sizer.spacing = 8;
      this.header_Sizer.add(this.summary_Label, 100);
      this.header_Sizer.add(this.elapsed_Label);

      this.operation_Label = new Label(this);
      this.operation_Label.useRichText = true;
      this.operation_Label.wordWrapping = true;
      this.operation_Label.text = "Waiting to start…";

      this.operationCount_Label = new Label(this);
      this.operationCount_Label.textAlignment = TextAlign_Right | TextAlign_VertCenter;
      this.operationCount_Label.text = "";

      this.jobs_Tree = new TreeBox(this);
      this.jobs_Tree.numberOfColumns = 6;
      this.jobs_Tree.headerVisible = true;
      this.jobs_Tree.rootDecoration = false;
      this.jobs_Tree.alternateRowColor = true;
      this.jobs_Tree.setHeaderText(0, "Chunk");
      this.jobs_Tree.setHeaderText(1, "Lights");
      this.jobs_Tree.setHeaderText(2, "Status");
      this.jobs_Tree.setHeaderText(3, "Current / last operation");
      this.jobs_Tree.setHeaderText(4, "Time");
      this.jobs_Tree.setHeaderText(5, "Output method");
      this.jobs_Tree.setColumnWidth(0, 190);
      this.jobs_Tree.setColumnWidth(1, 55);
      this.jobs_Tree.setColumnWidth(2, 90);
      this.jobs_Tree.setColumnWidth(3, 330);
      this.jobs_Tree.setColumnWidth(4, 75);
      this.jobs_Tree.setColumnWidth(5, 165);
      this.jobs_Tree.minHeight = compactUI?120:300;
      for (let jobIndex = 0; jobIndex < jobs.length; ++jobIndex) {
         const progressNode = new TreeBoxNode(this.jobs_Tree);
         progressNode.setText(0, jobs[jobIndex].jobId);
         progressNode.setText(1, String(jobs[jobIndex].lightFrames));
         progressNode.setText(2, "PENDING");
         progressNode.setText(3, "Waiting");
         progressNode.setText(4, "—");
         progressNode.setText(5, jobs[jobIndex].integrationMethod || "IMAGE_INTEGRATION");
         this.jobNodes.push(progressNode);
      }

      this.close_Button = new PushButton(this);
      this.close_Button.text = "Close";
      this.close_Button.enabled = false;
      this.close_Button.onClick = function () { self.done(StdDialogCode_Ok); };

      this.bottom_Sizer = new HorizontalSizer;
      this.stop_Button=new PushButton(this);this.stop_Button.text="Stop after current operation";
      this.stop_Button.onClick=function(){betaCancelRequested=true;self.stop_Button.enabled=false;self.stop_Button.text="Stop requested…";if(betaRun){betaRun.stopRequestedUtc=(new Date()).toISOString();checkpointRunLog(true);}};
      this.logFolder_Button=new PushButton(this);this.logFolder_Button.text="Show private log";this.logFolder_Button.onClick=function(){betaRevealLog(activeRunLogPath,false);};
      this.logPath_Button=new PushButton(this);this.logPath_Button.text="Copy log path";this.logPath_Button.onClick=function(){betaRevealLog(activeRunLogPath,true);};
      if(compactUI){this.stop_Button.text="Stop";this.logFolder_Button.text="Logs";this.logPath_Button.text="Copy path";}
      this.reviewButton=new PushButton(this);this.reviewButton.enabled=false;this.reviewButton.text="Review (0)";
      this.reviewButton.onClick=function(){if(self.reviewQueue)self.reviewQueue.pick();};
      this.bottom_Sizer.add(this.reviewButton);
      this.bottom_Sizer.add(this.stop_Button);this.bottom_Sizer.add(this.logFolder_Button);this.bottom_Sizer.add(this.logPath_Button);
      this.bottom_Sizer.addStretch();
      this.bottom_Sizer.add(this.operationCount_Label);
      this.bottom_Sizer.addSpacing(12);
      this.bottom_Sizer.add(this.close_Button);

      this.sizer = new VerticalSizer;
      this.sizer.margin = 10;
      this.sizer.spacing = 8;
      this.sizer.add(this.title_Label);
      this.sizer.add(this.header_Sizer);
      this.sizer.add(this.operation_Label);
      this.sizer.add(this.jobs_Tree, 100);
      this.sizer.add(this.bottom_Sizer);
      this.adjustToContents();
      this.resize(compactUI?610:980,compactUI?340:520);

      this.clock_Timer = new Timer;
      this.clock_Timer.period = 0.5;
      this.clock_Timer.periodic = true;
      this.clock_Timer.onTimeout = function () { self.refreshClock(); };
      }
   }

   ProcessingProgressDialog.prototype.refreshClock = function () {
      const now = (new Date()).getTime();
      this.elapsed_Label.text = "Elapsed: " + formatDuration(now - this.startedAt);
      if (this.activeJobIndex >= 0 && this.jobStartedAt[this.activeJobIndex] !== undefined)
         this.jobNodes[this.activeJobIndex].setText(4, formatDuration(now - this.jobStartedAt[this.activeJobIndex]));
   };

   ProcessingProgressDialog.prototype.startMonitoring = function () {
      ramMonitor=this;
      this.startedAt = (new Date()).getTime();
      this.show();
      this.clock_Timer.start();
      processEvents();
   };

   ProcessingProgressDialog.prototype.startJob = function (jobIndex) {
      this.activeJobIndex = jobIndex;
      this.jobStartedAt[jobIndex] = (new Date()).getTime();
      this.jobNodes[jobIndex].setText(2, "RUNNING");
      this.jobNodes[jobIndex].setText(3, "Starting");
      this.operation_Label.text = "<b>"+(this.jobs[jobIndex].progressKind||"Chunk")+" " + String(jobIndex + 1) + " / " + String(this.jobs.length) +
         ": " + this.jobs[jobIndex].jobId + "</b> — Starting";
      processEvents();
   };

   ProcessingProgressDialog.prototype.updateOperation = function (jobIndex, stage, current, total, detail) {
      // Stage IDs already identify mosaic steps. Do not oscillate between
      // ID and display label, forcing two full log writes per progress tick.
      const task=this.jobs[jobIndex];
      betaOperation(task.progressKind==="Step"?task.jobId:task.jobId+"/"+stage,detail);
      this.activeJobIndex = jobIndex;
      this.operationCount_Label.text = total > 0 ? String(current) + " / " + String(total) : "";
      this.operation_Label.text = "<b>"+(this.jobs[jobIndex].progressKind||"Chunk")+" " + String(jobIndex + 1) + " / " + String(this.jobs.length) +
         ": " + this.jobs[jobIndex].jobId + "</b> — " + stage +
         (detail && detail.length > 0 ? ": " + detail : "");
      this.jobNodes[jobIndex].setText(2, "RUNNING");
      this.jobNodes[jobIndex].setText(3, stage + (detail && detail.length > 0 ? " — " + detail : ""));
      this.refreshClock();
      processEvents();
      if(this.reviewQueue)this.reviewQueue.service();
   };

   ProcessingProgressDialog.prototype.finishJob = function (jobIndex, elapsedMilliseconds, warningText, reused) {
      this.jobNodes[jobIndex].setText(2, reused ? "REUSED" : "COMPLETE");
      const completionText = this.jobs[jobIndex].progressKind ? (reused?"Step reused":"Step complete") : (reused ? "Completed master reused" : "Panel master complete");
      this.jobNodes[jobIndex].setText(3,
         warningText && warningText.length > 0 ? completionText + " — " + warningText : completionText);
      if (warningText && warningText.length > 0) {
         this.jobNodes[jobIndex].setTextColor(2, 0xffffb000);
         this.jobNodes[jobIndex].setTextColor(3, 0xffffb000);
      }
      this.jobNodes[jobIndex].setText(4, formatDuration(elapsedMilliseconds));
      if(!this.finishedRows)this.finishedRows={};
      if(!this.finishedRows[jobIndex]){this.finishedRows[jobIndex]=true;++this.completedJobs;}
      this.activeJobIndex=-1;
      this.summary_Label.text = "Completed: " + String(this.completedJobs) + " / " + String(this.jobs.length) +
         " — Remaining: " + String(this.jobs.length - this.completedJobs);
      this.refreshClock();
      processEvents();
   };

   ProcessingProgressDialog.prototype.failJob = function (jobIndex, errorText, continuing) {
      if (jobIndex >= 0) {
         this.jobNodes[jobIndex].setText(2, "FAILED");
         this.jobNodes[jobIndex].setText(3, errorText);
         this.jobNodes[jobIndex].setTextColor(2, 0xffff6060);
         this.jobNodes[jobIndex].setTextColor(3, 0xffff6060);
      }
      this.operation_Label.text = "<b>Processing stopped:</b> " + errorText;
      this.activeJobIndex=-1;
      if(!continuing)this.finishMonitoring(false);
   };

   ProcessingProgressDialog.prototype.finishMonitoring = function (succeeded) {
      if(ramMonitor===this)ramMonitor=null;
      if (this.monitorFinished)
         return;
      this.monitorFinished = true;
      this.reviewButton.enabled=false;this.reviewQueue=null;
      this.clock_Timer.stop();
      this.refreshClock();
      if (succeeded) {
         this.operation_Label.text = this.jobs.length&&this.jobs[0].progressKind ? "<b>Mosaic processing complete.</b> All steps finished." : "<b>Processing complete.</b> Final masters ready.";
         this.operationCount_Label.text = "";
      }
      this.close_Button.enabled = true;
      this.stop_Button.enabled = false;
      processEvents();
   };

   class PipelineDialog extends Dialog {
      constructor() {
         super();
      const self = this;
      this.windowTitle = SCRIPT_NAME + " " + SCRIPT_VERSION + " — " + SCRIPT_RELEASE;
      this.minWidth = 1280;
      this.minHeight = 760;
      this.inputFiles = [];
      this.forcedTypes = {};
      this.rootFolders = [];
      this.frameCache = {};
      this.scanErrors = {};
      this.visiblePageKeys = [];
      this.lastFolderParent = "";
      this.currentManifest = null;
      this.excludedGroupKeys=[];this.disabledFilters=[];
      this.refreshingGroupChecks=false;
      this.currentProjectDirectory = "";

      this.intro_Label = new Label(this);
      this.intro_Label.useRichText = true;
      this.intro_Label.wordWrapping = true;
      this.intro_Label.text =
         "<b>"+SCRIPT_NAME+" "+SCRIPT_VERSION+" — "+SCRIPT_RELEASE+"</b><br/>" +
         "Choose a project folder, then add files or a directory. Right-click a group to edit. Double-click a Calibration Plan row to override matching. " +
         "Each selected filter gets a master. RGB, SHO and HOO are built when their channels are available.";

      this.frames_TabBox = new TabBox(this);
      this.frames_TabBox.minHeight = 520;
      this.frameTrees = {};
      this.framePages = {};
      for (let tabIndex = 0; tabIndex < FRAME_TAB_TYPES.length; ++tabIndex) {
         const tabType = FRAME_TAB_TYPES[tabIndex];
         const tabPage = new Control(this.frames_TabBox);
         const tabTree = createFrameTree(tabPage);
         tabPage.sizer = new VerticalSizer;
         tabPage.sizer.margin = 6;
         tabPage.sizer.add(tabTree, 100);
         tabTree.toolTip="Right-click a file or group to edit its assignments. Select several rows to edit together.";
         libraryActions(tabPage,tabTree,"Edit selected…",node=>editLibrary(self,tabType,node));
         tabPage.visible = false;
         this.framePages[tabType] = tabPage;
         this.frameTrees[tabType] = tabTree;
      }
      this.calibrationPage = new Control(this.frames_TabBox);
      this.calibrationTree = createCalibrationTree(this.calibrationPage);
      this.calibrationPage.sizer = new VerticalSizer;
      this.calibrationPage.sizer.margin = 6;
      this.calibrationPage.sizer.add(this.calibrationTree, 100);
      this.calibrationTree.toolTip="Double-click a row to inspect or change its calibration assignments.";
      libraryActions(this.calibrationPage,this.calibrationTree,"Edit assignments…",(node,col)=>editCalibration(self,node,col));
      this.calibrationPage.visible = false;
      this.integrationPage = new Control(this.frames_TabBox);
      this.integrationTree = createIntegrationTree(this.integrationPage);
      this.integrationTree.toolTip="Check groups to include them in processing and final mosaics. Unchecked groups and source files are retained. Changes are saved with the project.";
      this.integrationTree.onNodeUpdated=function(node,column){
         if(self.refreshingGroupChecks || column!==0 || !node.integrationJob || !node.checkable)return;
         try {
            setIntegrationGroupIncluded(self,node.integrationJob,node.checked);
            if(self.currentManifest){const jobs=includedIntegrationJobs(self.currentManifest);self.run_Button.enabled=jobs.length>0&&jobs.every(function(job){return isRunnableJobStatus(job.status);});}
            self.status_Label.text=(node.checked?"Included: ":"Excluded: ")+node.integrationJob.jobId+". Selection saved with project; files retained.";
         }catch(error){self.refreshingGroupChecks=true;node.checked=groupIsIncluded(self,node.integrationJob);self.refreshingGroupChecks=false;
            (new MessageBox(String(error),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
      };
      this.integrationPage.sizer = new VerticalSizer;
      this.integrationPage.sizer.margin = 6;
      this.integrationPage.sizer.add(this.integrationTree, 100);
      this.integrationPage.visible = false;

      this.keepUnclassified=true;
      this.files_Button=new PushButton(this);this.files_Button.text="+ Files";
      this.files_Button.onClick=()=>self.addFrameSource("FILES");
      this.directory_Button=new PushButton(this);this.directory_Button.text="+ Directory";
      this.directory_Button.toolTip="Scan this folder and all subfolders for FITS and XISF lights, calibration frames and masters.";
      this.directory_Button.onClick=()=>self.addFrameSource("FOLDER");
      this.remove_Button = new PushButton(this);
      this.remove_Button.text = "Remove Selected";
      this.remove_Button.onClick = function () {
         self.invalidatePlan();
         const remove = self.selectedFramePaths(activeTab(self));
         self.inputFiles = self.inputFiles.filter(function (path) {
            if (remove[path.toLowerCase()] !== undefined) {
               delete self.forcedTypes[path.toLowerCase()];
               delete self.frameCache[path.toLowerCase()];
               delete self.scanErrors[path.toLowerCase()];
               return false;
            }
            return true;
         });
         self.refreshFrameTabs();
      };

      this.clear_Button = new PushButton(this);
      this.clear_Button.text = "Clear tab";
      this.clear_Button.toolTip="Remove all frames on the current frame tab from the list only.";
      this.clear_Button.onClick=function(){
         const tabs=self.frames_TabBox;
         const index="currentPageIndex" in tabs?tabs.currentPageIndex:("currentPage" in tabs?tabs.currentPage:null);
         const key=typeof index==="number"?self.visiblePageKeys[index]:self.visiblePageKeys.find(k=>self.pageForKey(k)===index);
         if(FRAME_TAB_TYPES.indexOf(key)<0){
            self.status_Label.text="Select a frame tab first. Plan summaries cannot be cleared.";return;
         }
         const count=clearFrameTab(self,key);
         if(count)self.status_Label.text="Cleared "+count+" from "+FRAME_TAB_LABELS[FRAME_TAB_TYPES.indexOf(key)]+". Build and save to update the project.";
      };

      this.fileButtons_Sizer=new HorizontalSizer;
      this.fileButtons_Sizer.spacing=6;
      this.fileButtons_Sizer.add(this.files_Button);
      this.fileButtons_Sizer.add(this.directory_Button);
      this.fileButtons_Sizer.add(this.remove_Button);
      this.fileButtons_Sizer.add(this.clear_Button);
      this.shortPaths=new CheckBox(this);
      this.shortPaths.text="Hide shared path";
      this.shortPaths.checked=true;
      this.shortPaths.onCheck=function(){self.refreshFrameTabs();};
      this.fileButtons_Sizer.add(this.shortPaths);
      this.fileButtons_Sizer.addStretch();

      this.project_Label = new Label(this);
      this.project_Label.text = "1. Project folder:";
      this.project_Label.textAlignment = TextAlign_Right | TextAlign_VertCenter;

      this.project_Edit = new Edit(this);
      this.project_Edit.toolTip = "Select the existing output folder to restore its saved plan, lights and calibration library. For a new project, choose an empty output folder first.";
      this.project_Edit.onTextUpdated = function () { projectFolderTextChanged(self); };

      this.project_Button = new PushButton(this);
      this.project_Button.text = "Choose Project Folder…";
      this.project_Button.onClick = function () {
         const dialog = new GetDirectoryDialog;
         dialog.caption = "Select an existing AstroHog project/output folder";

         // Never let the native folder dialog inherit an unrelated current
         // working directory when we already know which drive/project is in use.
         let initialDirectory = "";
         const typedProject = self.project_Edit.text.trim();
         if (typedProject.length > 0) {
            try {
               const candidate = requireAbsoluteFilesystemPath(typedProject, "Project folder");
               if (File.directoryExists(candidate))
                  initialDirectory = candidate;
            } catch (error) {}
         }
         if (initialDirectory.length === 0 && self.currentProjectDirectory.length > 0 &&
             File.directoryExists(self.currentProjectDirectory))
            initialDirectory = self.currentProjectDirectory;
         if (initialDirectory.length === 0 && self.inputFiles.length > 0) {
            const sourceParent = canonicalPath(parentDirectory(self.inputFiles[0]));
            if (sourceParent.length > 0 && File.directoryExists(sourceParent))
               initialDirectory = sourceParent;
         }
         if (initialDirectory.length > 0)
            dialog.initialPath = directoryDialogPath(initialDirectory);

         if (dialog.execute()) {
            try {
               const directory = requireAbsoluteFilesystemPath(dialog.directoryPath, "Project folder");
               if (!File.directoryExists(directory))
                  throw new Error("Choose an existing project/output folder. AstroHog will not create the project root implicitly: " + directory);
               self.project_Edit.text = directory;
               console.noteln("<end><cbr>Selected AstroHog project folder: " + directory);
               self.status_Label.text="Loading saved project from "+directory+"…";
               processEvents();
               if (self.loadProjectDirectory(directory, true)===false) {
                  installSourceLocations(null);
                  self.invalidatePlan();
                  const expected=projectOutputPath(directory,"astrohog-project.json");
                  self.status_Label.text = "No saved plan found: "+expected+". Use Load Saved Plan to select the project JSON, or add frames for a new project.";
                  console.warningln("<end><cbr>No saved plan found at: "+expected);
                  if(File.directoryExists(projectOutputPath(directory,"wbpp")))
                     (new MessageBox("This folder contains processing outputs but no astrohog-project.json was found. Use Load Saved Plan to select the saved project JSON. Do not rebuild a new plan over this folder yet.\n\nExpected: "+expected,SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();
               }
            } catch (error) {
               self.invalidatePlan();
               self.status_Label.text="Project restore failed: "+String(error);
               console.criticalln("<end><cbr>Project restore failed: "+String(error));
               (new MessageBox(String(error), SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
            }
         }
      };

      this.project_Sizer = new HorizontalSizer;
      this.project_Sizer.spacing = 6;
      this.project_Sizer.add(this.project_Label);
      this.project_Sizer.add(this.project_Edit, 100);
      this.project_Sizer.add(this.project_Button);

      this.projectHelp_Label=new Label(this);
      this.projectHelp_Label.wordWrapping=true;
      this.projectHelp_Label.text="Existing project: choose its output folder to restore the saved plan and all frames automatically. New project: choose an output folder, then add lights and calibration frames below.";
      this.loadPlan_Button=new PushButton(this);
      this.loadPlan_Button.text="Load Saved Plan";
      this.loadPlan_Button.toolTip="Load the plan and frame library from the project folder entered here.";
      this.loadPlan_Button.onClick=function(){
         try {
            const directory=self.project_Edit.text.trim();
            if(!directory.length || !self.loadProjectDirectory(directory,true))self.loadProject();
         }
         catch(error){(new MessageBox(String(error),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
      };
      this.project_Sizer.add(this.loadPlan_Button);


      this.advanced_Button = new PushButton(this);
      this.advanced_Button.text = "Advanced options ▸";
      this.advanced_Button.toolTip = "Show optional processing, cache, diagnostic and solver settings.";

      this.sidebar=new ScrollBox(this);this.sidebar.visible=false;
      this.sidebar.autoScroll=true;this.sidebar.minWidth=255;
      this.advanced_Control = new Control(this.sidebar.viewport);

      this.localNormalization_CheckBox = new CheckBox(this.advanced_Control);
      this.localNormalization_CheckBox.text = "Use LocalNormalization before final light integration";
      this.localNormalization_CheckBox.checked = true;
      this.localNormalization_CheckBox.toolTip =
         "Builds a preliminary panel master, generates XNML data for each registered light, " +
         "then performs the final integration with LocalNormalization enabled. Automatically skipped below three lights.";

      this.cleanup_CheckBox = new CheckBox(this);
      this.cleanup_CheckBox.text = "Remove intermediate images after a successful run";
      this.cleanup_CheckBox.checked = false;
      this.cleanup_CheckBox.toolTip = "Off on project load. Runs only after all planned final FITS masters pass geometry/WCS header checks. Removes recorded calibrated/registered images, normalization data and projections. Retains inputs, calibration/panel/uncropped/final masters, rejection diagnostics and logs. Failure/cancellation retains working files. Delayed cleanup increases peak disk usage.";

      this.scale_Label = new Label(this.advanced_Control);
      this.scale_Label.text = "Solver scale override (arcsec/pixel; 0 = auto):";
      this.scale_Label.textAlignment = TextAlign_Left | TextAlign_VertCenter;
      this.scale_Edit = new Edit(this.advanced_Control);
      this.scale_Edit.text = "0";
      this.scale_Edit.setFixedWidth(80);
      this.scale_Edit.toolTip = "Leave at 0 for automatic scale detection from an existing WCS solution or focal-length/pixel-size metadata. Enter a value only as an advanced override.";
      this.scale_Sizer = new HorizontalSizer;
      this.scale_Sizer.spacing = 8;
      this.scale_Sizer.add(this.scale_Label);
      this.scale_Sizer.add(this.scale_Edit);
      this.scale_Sizer.addStretch();

      // Legacy setting is inert: one end-of-success cleanup checkbox controls storage.
      this.discardProjections_CheckBox = {checked:false};
      this.developer_Button=new PushButton(this.advanced_Control);
      this.developer_Button.text="Developer tools ▸";
      this.developer_Control=new Control(this.advanced_Control);this.developer_Control.visible=false;
      this.developer_Button.onClick=function(){self.developer_Control.visible=!self.developer_Control.visible;self.developer_Button.text=self.developer_Control.visible?"Developer tools ▾":"Developer tools ▸";self.layoutSidebar();};
      this.troubleshooting_Button=new PushButton(this.advanced_Control);
      this.troubleshooting_Button.text="Troubleshooting ▸";
      this.troubleshooting_Control=new Control(this.advanced_Control);this.troubleshooting_Control.visible=false;
      this.troubleshooting_Button.onClick=function(){self.troubleshooting_Control.visible=!self.troubleshooting_Control.visible;self.troubleshooting_Button.text=self.troubleshooting_Control.visible?"Troubleshooting ▾":"Troubleshooting ▸";self.layoutSidebar();};

      this.previewMosaics_CheckBox = new CheckBox(this.developer_Control);
      this.previewMosaics_CheckBox.text = "Generate diagnostic coverage preview mosaics";
      this.previewMosaics_CheckBox.checked = false;
      this.previewMosaics_CheckBox.toolTip = "Optional reduced-resolution coverage average for inspection. Final photometric mosaics are unaffected.";

      this.continueUnsolved_CheckBox=new CheckBox(this.advanced_Control);
      this.continueUnsolved_CheckBox.text="Continue if a panel cannot match the star catalog";
      this.continueUnsolved_CheckBox.checked=true;
      this.continueUnsolved_CheckBox.toolTip="Omit a panel only after both catalog alignments fail. Each selected filter must retain at least one solved panel.";
      this.coverageMaps_CheckBox = new CheckBox(this.advanced_Control);
      this.coverageMaps_CheckBox.text = "Save coverage and weight maps";
      this.coverageMaps_CheckBox.checked = true;
      this.uncropped_CheckBox=new CheckBox(this.advanced_Control);
      this.uncropped_CheckBox.text="Also open uncropped filter masters after processing";
      this.uncropped_CheckBox.checked=false;
      this.uncropped_CheckBox.toolTip="Includes the full-canvas filter images when automatic opening is enabled and memory permits.";
      this.inspectUncropped_Button=new PushButton(this.advanced_Control);
      this.inspectUncropped_Button.text="Open saved uncropped masters now…";
      this.inspectUncropped_Button.onClick=function(){
         try{
            const result=self.currentManifest&&self.currentManifest.mosaic;
            if(!result||result.status!=="COMPLETE")throw Error("Load the completed project first.");
            const targets=uncroppedDisplayItems(result.filters);
            if(!targets.length)throw Error("This project has no recorded uncropped filter masters.");
            const rows=openFinalMasters(targets,null,true,self.currentProjectDirectory,true);
            const info=rows.map(r=>r.label+": "+r.state+(r.state==="opened"||r.state==="already open"?"":" — "+r.path)).join("\n");
            (new MessageBox(info,SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();
         }catch(e){(new MessageBox(String(e),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
      };
      this.inspectOutput_Button=new PushButton(this.advanced_Control);
      this.inspectOutput_Button.text="Open one saved output…";
      this.inspectOutput_Button.onClick=function(){
         try{
            const m=self.currentManifest&&self.currentManifest.mosaic;
            if(!m||m.status!=="COMPLETE")throw Error("Load the completed project first.");
            const targets=uncroppedDisplayItems(m.filters).concat(mapOutputs(m.filters),m.filters,m.colorMasters||[]);
            const dlg=new Dialog;dlg.windowTitle="Open one saved output";dlg.sizer=new VerticalSizer;dlg.sizer.margin=8;
            const list=new ComboBox(dlg);targets.forEach(t=>list.addItem(t.label||masterLightId(t.filter)));dlg.sizer.add(list);
            const buttons=new HorizontalSizer,ok=new PushButton(dlg),cancel=new PushButton(dlg);
            ok.text="Open";cancel.text="Cancel";ok.onClick=()=>dlg.done(StdDialogCode_Ok);cancel.onClick=()=>dlg.done(StdDialogCode_Cancel);
            buttons.add(ok);buttons.add(cancel);dlg.sizer.add(buttons);dlg.adjustToContents();
            if(dlg.execute()!==StdDialogCode_Ok)return;
            const target=Object.assign({},targets[list.currentItem],{reused:true});
            const row=openFinalMasters([target],null,true,self.currentProjectDirectory,true)[0];
            self.status_Label.text=row.label+": "+row.state+" — "+row.path;
         }catch(e){(new MessageBox(String(e),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
      };
      this.autoOpen_CheckBox=new CheckBox(this.advanced_Control);
      this.autoOpen_CheckBox.text="Open finished masters and weight sums when RAM permits";
      this.autoOpen_CheckBox.checked=true;
      this.autoOpen_CheckBox.toolTip="On systems with 8 GiB or less, leave full-size images on disk. The output index lists all paths.";
      this.coverageMaps_CheckBox.toolTip = "Binary support and approximate master weight sums, not accepted-subframe counts, exposure-time maps or calibrated SNR. Adds disk I/O.";

      this.rotateCrop_CheckBox=new CheckBox(this.advanced_Control);
      this.rotateCrop_CheckBox.text="Optimize shared crop rotation (one extra resampling if beneficial)";
      this.rotateCrop_CheckBox.checked=true;
      this.rotateCrop_CheckBox.toolTip="Search angles using conservative selected-filter coverage. Rotate only if retained area increases by more than 1%; all outputs share the same original-scale sky grid. Turn off for axis-aligned crop.";
      this.gradientMono_CheckBox=new CheckBox(this.advanced_Control);
      this.gradientMono_CheckBox.text="Auto GradientCorrection on final mono masters";
      this.gradientMono_CheckBox.checked=false;
      this.gradientMono_CheckBox.toolTip="Native automatic convergence, structure protection, simplified polynomial model. Off by default. Runs on cropped output copies; original mosaics remain unchanged. Inspect faint nebulosity afterwards.";
      this.gradientColor_CheckBox=new CheckBox(this.advanced_Control);
      this.gradientColor_CheckBox.text="Auto GradientCorrection on final RGB, SHO and HOO composites";
      this.gradientColor_CheckBox.checked=true;
      this.gradientColor_CheckBox.toolTip="Runs after ChannelCombination. Enabled by default. With mono correction enabled, composites receive an additional correction after combination.";
      this.gradientDegree_Label=new Label(this.advanced_Control);this.gradientDegree_Label.text="Gradient model degree (1 = plane):";
      this.gradientDegree_SpinBox=new SpinBox(this.advanced_Control);this.gradientDegree_SpinBox.minValue=1;this.gradientDegree_SpinBox.maxValue=4;this.gradientDegree_SpinBox.value=1;
      this.gradientDegree_Sizer=new HorizontalSizer;this.gradientDegree_Sizer.spacing=8;
      this.gradientDegree_Sizer.add(this.gradientDegree_Label);this.gradientDegree_Sizer.add(this.gradientDegree_SpinBox);this.gradientDegree_Sizer.addStretch();

      this.relinkSources_Button=new PushButton(this.advanced_Control);
      this.relinkSources_Button.text="Relink Moved Source Folder…";
      this.relinkSources_Button.enabled=false;
      this.relinkSources_Button.toolTip="Scan a new parent folder recursively for missing original files. Names and saved acquisition metadata must match. Completed stack/cache identities stay unchanged. Requires unchanged original exposures, not edited or renamed substitutes.";
      this.relinkSources_Button.onClick=function(){self.relinkSourceFolder();};

      this.repairChunk_Button=new PushButton(this.developer_Control);
      this.repairChunk_Button.text="Rebuild One Chunk with Integration Checks…";
      this.repairChunk_Button.enabled=false;
      this.repairChunk_Button.onClick=function(){self.prepareChunkIntegrationRepair();};

      this.exportPhotometry=function(){
         try {
            if(!self.currentManifest||!self.currentProjectDirectory)throw new Error("Load the existing project folder first.");
            self.enabled=false;self.status_Label.text="Packaging existing photometry samples…";processEvents();
            const output=exportPhotometryBundle(self.currentManifest,self.currentProjectDirectory);
            self.status_Label.text="Saved logs/AstroHog-photometry-samples.json";
            (new MessageBox("Private diagnostic: includes the full log and image samples. Do not post publicly.\n\n"+output,SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();
         }catch(error){self.status_Label.text="Photometry export could not be completed.";(new MessageBox(String(error),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
         finally{self.enabled=true;}
      };
      this.developer_Control.sizer=new VerticalSizer;this.developer_Control.sizer.spacing=6;
      this.developer_Control.sizer.add(this.previewMosaics_CheckBox);this.developer_Control.sizer.add(this.repairChunk_Button);
      this.troubleshooting_Control.sizer=new VerticalSizer;this.troubleshooting_Control.sizer.spacing=6;
      const auditType=new ComboBox(this.troubleshooting_Control);
      ["Check / compare flats","Scan lights for obstructions","Check coverage holes","Export photometry samples","Summarize saved panel backgrounds","Review FITS folder / collect bad subs"].forEach(t=>auditType.addItem(t));
      auditType.currentItem=0;
      const auditStart=new PushButton(this.troubleshooting_Control);auditStart.text="Run diagnostic…";
      auditStart.toolTip="Use the loaded plan. Diagnostic reports go to logs/ without replacing the last processing log.";
      auditStart.onClick=function(){
         try{
            if(auditType.currentItem===5){reviewSubs();return;}
            if(!self.currentManifest||!self.currentProjectDirectory)throw Error("Load or build a saved plan first.");
            const folder=logDirectory(self.currentProjectDirectory);
            if(auditType.currentItem===4){
               const state=readJson(projectOutputPath(self.currentProjectDirectory,"mosaic/mosaic-state.json"));
               if(!state.filters||!state.filters.length)throw Error("No saved mosaic filters available.");
               const report={version:SCRIPT_VERSION,status:state.status,completedUtc:state.completedUtc,
                  note:"Saved mosaic state only. Outer vs central patch medians include real sky structure. Matched values are predictions before blending. No new images were sampled.",
                  filters:state.filters.map(function(f){
                     const w=f.weights||{},v=w.backgroundValidation||{},rows=fieldProfileSummary(w);
                     const valid=rows.map(r=>r.rawEdgePct).filter(Number.isFinite);
                     return {filter:f.filter,reference:w.overlapReferenceJobId,model:v.selected,overlaps:v.final,
                        heldOut:v.selectedHeldOut,panels:rows,medianRawEdgePct:valid.length?numericMedian(valid):null};
                  })};
               const output=folder+"/AstroHog-FieldSummary.json";saveJson(output,report);
               const lines=report.filters.map(f=>f.filter+": "+(f.medianRawEdgePct===null?"no usable grid":f.medianRawEdgePct.toFixed(2)+"%"));
               (new MessageBox("Median panel edge vs center (before matching)\n"+lines.join("\n")+"\n\n"+output,SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();
               return;
            }
            if(auditType.currentItem===2){self.diagnoseCoverageHoles();return;}
            if(auditType.currentItem===3){self.exportPhotometry();return;}
            self.enabled=false;console.show();
            if(auditType.currentItem===1)scanPlanTrees(self,folder);
            else auditFlatResponse(self,folder);
            self.status_Label.text="Ready. Diagnostic reports are saved in logs/.";
         }catch(e){self.status_Label.text="Diagnostic stopped: "+e;(new MessageBox(String(e),SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();}
         finally{self.enabled=true;}
      };
      this.troubleshooting_Control.sizer.add(auditType);
      this.troubleshooting_Control.sizer.add(auditStart);

      this.advanced_Control.sizer = new VerticalSizer;
      this.advanced_Control.sizer.margin = 8;
      this.advanced_Control.sizer.spacing = 6;
      this.exportReport_Button=new PushButton(this.advanced_Control);
      this.exportReport_Button.text="Export Final Acquisition Report";
      this.exportReport_Button.toolTip="Write logs/AstroHog-final-report.json from the completed plan and final FITS headers, without restacking or reading raw pixel data.";
      this.exportReport_Button.onClick=function(){
         try {
            if(!self.currentManifest||!self.currentManifest.mosaic||self.currentManifest.mosaic.status!=="COMPLETE")
               throw new Error("Load a completed AstroHog project first.");
            betaVerifyFinalOutputs(self.currentManifest.mosaic,self.currentProjectDirectory,self.currentManifest);
            const path=writeFinalAcquisitionReport(self.currentManifest,self.currentManifest.mosaic,self.currentProjectDirectory);
            self.status_Label.text="Final acquisition report saved: logs/AstroHog-final-report.json";
            (new MessageBox("Final acquisition report saved. No image processing was required.\n\n"+path,SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();
         }catch(error){(new MessageBox(String(error),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
      };
      this.advanced_Control.sizer.add(this.exportReport_Button);
      this.advanced_Control.sizer.add(this.relinkSources_Button);
      this.cosmetic_CheckBox=new CheckBox(this.advanced_Control);
      this.cosmetic_CheckBox.text="Correct hot pixels (4 sigma)";
      this.cosmetic_CheckBox.checked=true;
      this.cosmetic_CheckBox.toolTip="Run PixInsight CosmeticCorrection on each light before registration, after any calibration. Hot pixels only. Works without darks. Changing this setting selects a separate panel cache.";
      this.advanced_Control.sizer.add(this.cosmetic_CheckBox);
      this.tryFlagged_CheckBox=new CheckBox(this.advanced_Control);
      this.tryFlagged_CheckBox.text="Try all questionable subs";
      this.tryFlagged_CheckBox.checked=false;
      this.tryFlagged_CheckBox.toolTip="Attempt registration even after low star counts. Keep registered focus and obstruction warnings without Blink or timed skipping. Failed registrations and excluded groups stay out.";
      this.tryFlagged_CheckBox.onCheck=function(on){self.proceedBad_CheckBox.enabled=!on;};
      this.advanced_Control.sizer.add(this.tryFlagged_CheckBox);
      this.advanced_Control.sizer.add(this.localNormalization_CheckBox);
      this.advanced_Control.sizer.add(this.scale_Sizer);
      this.advanced_Control.sizer.add(this.coverageMaps_CheckBox);
      this.advanced_Control.sizer.add(this.continueUnsolved_CheckBox);
      this.allowIsolated_CheckBox=new CheckBox(this.advanced_Control);
      this.allowIsolated_CheckBox.text="Offer to continue without isolated panels";
      this.allowIsolated_CheckBox.checked=true;
      this.allowIsolated_CheckBox.toolTip="After photometry, show the coverage impact and ask before omitting any panel with no accepted stellar overlaps.";
      this.advanced_Control.sizer.add(this.allowIsolated_CheckBox);
      this.advanced_Control.sizer.add(this.autoOpen_CheckBox);
      this.advanced_Control.sizer.add(this.uncropped_CheckBox);this.advanced_Control.sizer.add(this.inspectUncropped_Button);this.advanced_Control.sizer.add(this.inspectOutput_Button);
      [["WeightSum","Open saved weight sums"],["Coverage","Open saved coverage maps"],["PanelSubs","Open saved panel depth maps"]].forEach(function(pair){
         const b=new PushButton(self.advanced_Control);b.text=pair[1];
         b.onClick=function(){try{
            const state=readJson(projectOutputPath(self.currentProjectDirectory,"mosaic/mosaic-state.json"));
            const targets=mapOutputs(state.filters||[],pair[0]).map(function(t){return Object.assign({},t,{reused:true});});
            if(!targets.length)throw Error("No saved "+pair[0]+" maps in current mosaic state.");
            const rows=openFinalMasters(targets,null,true,self.currentProjectDirectory,true);
            self.status_Label.text=rows.map(function(r){return r.label+": "+r.state;}).join("; ");
         }catch(e){(new MessageBox(String(e),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}};
         self.advanced_Control.sizer.add(b);
      });
      this.advanced_Control.sizer.add(this.rotateCrop_CheckBox);
      this.advanced_Control.sizer.add(this.gradientMono_CheckBox);
      this.advanced_Control.sizer.add(this.gradientColor_CheckBox);
      this.advanced_Control.sizer.add(this.gradientDegree_Sizer);
      this.reviewFrames_Button=new PushButton(this.troubleshooting_Control);
      this.reviewFrames_Button.text="Open AstroHog Blink…";this.reviewFrames_Button.onClick=function(){self.offerSubframeReview(null);};
      this.autoBlink_CheckBox=new CheckBox(this.troubleshooting_Control);this.autoBlink_CheckBox.text="Open Blink automatically on star failures";
      this.autoBlink_CheckBox.checked=true;
      try{const saved=Settings.read("AstroHog/AutoBlink",DataType_Boolean);if(saved===false)this.autoBlink_CheckBox.checked=false;}catch(e){}
      this.autoBlink_CheckBox.onCheck=function(value){try{Settings.write("AstroHog/AutoBlink",DataType_Boolean,value);}catch(e){}};
      this.performance_CheckBox=new CheckBox(this.troubleshooting_Control);
      this.performance_CheckBox.text="Log performance via PowerShell (Windows)";
      this.performance_CheckBox.checked=false;
      this.performance_CheckBox.toolTip="Off at launch. Sample this PixInsight instance and host every ~10 seconds using Windows PowerShell. Summaries go into the usual support log. No software installation required.";
      // Explicit opt-in for this session, regardless of historical preferences.
      if(/windows/i.test(String(CoreApplication.platform)))this.troubleshooting_Control.sizer.add(this.performance_CheckBox);
      else {this.performance_CheckBox.checked=false;this.performance_CheckBox.hide();}
      this.troubleshooting_Control.sizer.add(this.autoBlink_CheckBox);
      this.troubleshooting_Control.sizer.add(this.reviewFrames_Button);
      this.advanced_Control.sizer.add(this.troubleshooting_Button);this.advanced_Control.sizer.add(this.troubleshooting_Control);
      this.advanced_Control.sizer.add(this.developer_Button);this.advanced_Control.sizer.add(this.developer_Control);

      this.layoutSidebar=function(){
         if(!self.sidebar.visible)return;
         const v=self.sidebar.viewport,c=self.advanced_Control;
         c.adjustToContents();
         self.sidebar.maxVerticalScrollPosition=Math.max(0,c.height-v.height);
         self.sidebar.maxHorizontalScrollPosition=Math.max(0,c.width-v.width);
         c.move(-self.sidebar.horizontalScrollPosition,-self.sidebar.verticalScrollPosition);
      };
      this.sidebar.onVerticalScrollPosUpdated=this.sidebar.onHorizontalScrollPosUpdated=function(){
         self.advanced_Control.move(-self.sidebar.horizontalScrollPosition,-self.sidebar.verticalScrollPosition);
      };
      this.sidebar.viewport.onResize=function(){self.layoutSidebar();};
      this.advanced_Button.onClick=function(){self.sidebar.visible=!self.sidebar.visible;
         self.advanced_Button.text=self.sidebar.visible?"Hide advanced ◂":"Advanced options ▸";self.layoutSidebar();};

      this.resume_Label = new Label(this);
      this.resume_Label.wordWrapping = true;
      this.resume_Label.text = "Saved projects restore their frames and reuse compatible work. Missing calibration frames are allowed. Use Export support report for public issues.";

      this.status_Label = new Label(this);
      this.status_Label.useRichText = true;
      this.status_Label.wordWrapping = true;
      this.status_Label.text = "Choose a project folder first. Existing plans restore the frame library automatically.";

      this.scan_Button = new PushButton(this);
      this.scan_Button.text = "Preview && Build Plan";
      this.scan_Button.onClick = function () { self.scanAndSave(); };

      this.run_Button = new PushButton(this);
      this.run_Button.text = "Run Pipeline";
      this.run_Button.defaultButton = true;
      this.run_Button.enabled = false;
      this.run_Button.toolTip = "Execute every READY chunk and write restartable outputs into the project folder.";
      this.run_Button.onClick = function () { self.runProcessingPlan(); };

      this.close_Button = new PushButton(this);
      this.close_Button.text = "Close";
      this.close_Button.onClick = function () { self.done(StdDialogCode_Cancel); };

      this.action_Sizer = new HorizontalSizer;
      this.action_Sizer.spacing = 8;
      this.action_Sizer.add(this.status_Label, 100);
      this.action_Sizer.add(this.scan_Button);
      this.action_Sizer.add(this.run_Button);
      this.action_Sizer.add(this.close_Button);

      this.sizer = new VerticalSizer;
      this.sizer.margin = 10;
      this.sizer.spacing = 8;
      this.uiSize_Button=new PushButton(this);
      this.uiSize_Button.setFixedSize(24,24);
      this.uiSize_Button.toolTip="Switch between compact and full layouts";
      this.uiHeader=new HorizontalSizer;this.uiHeader.add(this.intro_Label,100);this.uiHeader.addStretch();this.uiHeader.add(this.advanced_Button);this.uiHeader.add(this.uiSize_Button);
      this.sizer.add(this.uiHeader);
      this.sizer.add(this.project_Sizer);
      this.sizer.add(this.projectHelp_Label);
      this.frameBody=new HorizontalSizer;this.frameBody.spacing=6;this.frameBody.add(this.frames_TabBox,100);this.frameBody.add(this.sidebar,65);this.sizer.add(this.frameBody,100);
      this.sizer.add(this.fileButtons_Sizer);
      this.proceedBad_CheckBox=new CheckBox(this);
      this.proceedBad_CheckBox.text="Proceed through bad images (60 s)";
      this.proceedBad_CheckBox.toolTip="If pre-stack Blink is unattended, skip undecided flagged lights for this run after 60 seconds. Keep is honored. Removing lights from the plan requires Apply. Originals are kept.";
      this.proceedBad_CheckBox.checked=false;
      try{this.proceedBad_CheckBox.checked=Settings.read("AstroHog/ProceedBad60",DataType_Boolean)===true;}catch(e){}
      this.proceedBad_CheckBox.onCheck=function(on){
         try{Settings.write("AstroHog/ProceedBad60",DataType_Boolean,on);}catch(e){}
      };
      const finishOptions=new HorizontalSizer;finishOptions.spacing=12;
      finishOptions.add(this.cleanup_CheckBox);finishOptions.add(this.proceedBad_CheckBox);finishOptions.addStretch();
      this.sizer.add(finishOptions);

      this.sizer.add(this.resume_Label);
      this.betaMigration_Label=new Label(this);this.betaMigration_Label.wordWrapping=true;this.betaMigration_Label.visible=false;
      this.sizer.add(this.betaMigration_Label);
      this.logFolder_Button=new PushButton(this);this.logFolder_Button.text="Show private log";
      this.logFolder_Button.onClick=function(){const project=self.currentProjectDirectory||self.project_Edit.text.trim();if(project)betaRevealLog(projectOutputPath(project,"logs/AstroHog-latest.log"),false);};
      this.logPath_Button=new PushButton(this);this.logPath_Button.text="Copy log path";
      this.logPath_Button.onClick=function(){const project=self.currentProjectDirectory||self.project_Edit.text.trim();if(project)betaRevealLog(projectOutputPath(project,"logs/AstroHog-latest.log"),true);};
      this.exportSupport_Button=new PushButton(this);
      this.exportSupport_Button.text="Export support report";
      this.exportSupport_Button.toolTip="Create a shareable summary from the latest log. Paths, image headers, raw console text and error messages stay private.";
      this.exportSupport_Button.onClick=function(){showSupportReport(self);};
      this.logFolder_Button.toolTip="Full diagnostic log: may contain local paths, equipment, observing location and FITS headers. Keep private.";
      this.logPath_Button.toolTip="Copy the path to the private diagnostic log.";
      this.log_Sizer=new HorizontalSizer;this.log_Sizer.spacing=6;this.log_Sizer.add(this.exportSupport_Button);this.log_Sizer.add(this.logFolder_Button);this.log_Sizer.add(this.logPath_Button);this.log_Sizer.addStretch();
      this.sizer.add(this.log_Sizer);this.sizer.add(this.action_Sizer);
      function sizeUI(){
         self.minWidth=compactUI?440:1280;self.minHeight=compactUI?280:760;
         self.frames_TabBox.minHeight=compactUI?96:520;
         self.uiSize_Button.text=compactUI?"↗":"↙";
         self.intro_Label.visible=self.resume_Label.visible=self.projectHelp_Label.visible=!compactUI;
         self.cleanup_CheckBox.text=compactUI?"Clean up after success":"Remove intermediate images after a successful run";
         self.remove_Button.text=compactUI?"Remove":"Remove Selected";
         self.exportSupport_Button.text=compactUI?"Export report":"Export support report";
         self.project_Button.text=compactUI?"Folder…":"Choose Project Folder…";
         self.sidebar.visible=false;self.advanced_Button.text="Advanced options ▸";
         self.sizer.spacing=compactUI?3:8;self.sizer.margin=compactUI?4:10;
         self.adjustToContents();self.resize(compactUI?620:1280,compactUI?390:900);
      }
      this.uiSize_Button.onClick=function(){compactUI=!compactUI;try{Settings.write("AstroHog/CompactUI",DataType_Boolean,compactUI);}catch(e){}sizeUI();};
      sizeUI();
      }
   }

   PipelineDialog.prototype.addFrameSource = function (mode) {
      const frameLabel="FITS and XISF",frameType=null;
      if(mode==="FILES"){
         const fileDialog = new OpenFileDialog;
         fileDialog.multipleSelections = true;
         fileDialog.caption = "Select " + frameLabel.toLowerCase() + " files";
         fileDialog.filters = [["FITS and XISF images", "*.fit *.fits *.fts *.xisf"]];
         if (fileDialog.execute())
            this.addInputFiles(fileDialog.fileNames, frameType);
         return;
      }
      if (mode === "FOLDER") {
         const folderDialog = new GetDirectoryDialog;
         folderDialog.caption = "Select one " + frameLabel.toLowerCase() + " folder (all subfolders included)";
         const rememberedParent = this.lastFolderParent;
         if (rememberedParent.length > 0 && File.directoryExists(rememberedParent))
            folderDialog.initialPath = directoryDialogPath(rememberedParent);
         if (!folderDialog.execute())
            return;
         const root = canonicalPath(folderDialog.directoryPath);
         const parentDirectory = parentDirectoryOf(root);
         if (parentDirectory.length > 0 && File.directoryExists(parentDirectory))
            this.lastFolderParent = parentDirectory;
         let found = [];
         discoverFiles(root, found);
         this.rootFolders = uniqueSorted(this.rootFolders.concat([root]));
         this.addInputFiles(uniqueSorted(found), frameType, root);
      }
   };

   function clearFrameTab(ui,key){
      if(FRAME_TAB_TYPES.indexOf(key)<0)return 0;
      const before=ui.inputFiles.length;
      ui.inputFiles=ui.inputFiles.filter(function(p){
         const k=p.toLowerCase(),f=ui.frameCache[k];
         const type=libraryTab(f);
         if(type!==key)return true;
         delete ui.frameCache[k];delete ui.forcedTypes[k];delete ui.scanErrors[k];return false;
      });
      if(before===ui.inputFiles.length)return 0;
      if(key==="LIGHT"){ui.excludedGroupKeys=[];ui.disabledFilters=[];}
      if(!ui.inputFiles.length){ui.rootFolders=[];installSourceLocations(null);}
      ui.invalidatePlan();ui.refreshFrameTabs();
      return before-ui.inputFiles.length;
   }

   PipelineDialog.prototype.pageForKey = function (key) {
      if (key === "CALIBRATION_PLAN")
         return this.calibrationPage;
      if (key === "INTEGRATION_PLAN")
         return this.integrationPage;
      return this.framePages[key];
   };

   PipelineDialog.prototype.syncVisiblePages = function (countByType, calibrationPlan, integrationPlan) {
      const previous=activeTab(this);
      for (let removeIndex = this.visiblePageKeys.length - 1; removeIndex >= 0; --removeIndex) {
         this.pageForKey(this.visiblePageKeys[removeIndex]).visible = false;
         this.frames_TabBox.removePage(removeIndex);
      }
      this.visiblePageKeys = [];
      for (let typeIndex = 0; typeIndex < FRAME_TAB_TYPES.length; ++typeIndex) {
         const type = FRAME_TAB_TYPES[typeIndex];
         if ((countByType[type] || 0) > 0) {
            this.frames_TabBox.addPage(this.framePages[type], FRAME_TAB_LABELS[typeIndex]);
            this.framePages[type].visible = true;
            this.visiblePageKeys.push(type);
         }
      }
      if (calibrationPlan.length > 0) {
         this.frames_TabBox.addPage(this.calibrationPage, "Calibration Plan");
         this.calibrationPage.visible = true;
         this.visiblePageKeys.push("CALIBRATION_PLAN");
      }
      if (integrationPlan.length > 0) {
         this.frames_TabBox.addPage(this.integrationPage, "Integration groups");
         this.integrationPage.visible = true;
         this.visiblePageKeys.push("INTEGRATION_PLAN");
      }
      const at=this.visiblePageKeys.indexOf(previous);
      if(at>=0){
         if("currentPageIndex" in this.frames_TabBox)this.frames_TabBox.currentPageIndex=at;
         else if(typeof this.frames_TabBox.currentPage==="number")this.frames_TabBox.currentPage=at;
      }
   };

   PipelineDialog.prototype.addInputFiles = function (paths, forcedFrameType, root) {
      const before=new Set(this.inputFiles.map(p=>p.toLowerCase()));
      const candidates=uniqueSorted(paths.filter(isSupportedImage).map(inputSourceIdentity));
      const accepted=[],errors=[],seen=new Set(before);
      let ignored=0,updated=0;
      for(let i=0;i<candidates.length;i++){
         const path=candidates[i],key=path.toLowerCase(),auto=!!root||!forcedFrameType;
         if(auto&&(/\/(?:registered|calibrated|debayered|cosmetic|cosmetized|reprojected|mosaic\/masters|wbpp\/preparation|wbpp\/[^/]+\/revisions)[/]/i.test(path)||
            /^(?:master[ _-]*light|coverage_|weightsum_|paneldepth_)/i.test(displayFileName(path))||
            /_(?:cc|ln|abe|dbe|c_r|c_d_r)\.(?:fits?|fts|xisf)$/i.test(path)&&!importHints(path).master)){ignored++;continue;}
         this.status_Label.text="Reading headers "+(i+1)+" / "+candidates.length+"…";processEvents();
         try{
            let frame=metadataFromFile(path,null);
            const direct=forcedFrameType&&forcedFrameType.startsWith("MASTER_");
            if(frame.processedLight){ignored++;continue;}
            if(auto){
               if((frame.frameType==="UNKNOWN"&&!this.keepUnclassified)||forcedFrameType&&frame.frameType!==forcedFrameType&&
                  !(forcedFrameType==="DARK_FLAT"&&frame.frameType==="DARK")){ignored++;continue;}
               if(seen.has(key)&&forcedFrameType==="DARK_FLAT"&&frame.frameType==="DARK")continue;
            }else if(!direct&&frame.frameType!=="UNKNOWN"&&frame.frameType!==forcedFrameType&&
                     !(forcedFrameType==="DARK_FLAT"&&frame.frameType==="DARK")){
               ignored++;continue;
            }
            const assignment=auto&&this.forcedTypes[key]?this.forcedTypes[key]:auto?(forcedFrameType==="DARK_FLAT"&&frame.frameType==="DARK"?"DARK_FLAT":null):forcedFrameType;
            if(assignment)frame=metadataFromFile(path,assignment);
            copyLibraryOptions(frame,this.frameCache[key]);
            if(assignment)this.forcedTypes[key]=assignment;else delete this.forcedTypes[key];
            this.frameCache[key]=frame;delete this.scanErrors[key];
            if(!seen.has(key)){accepted.push(path);seen.add(key);}else ++updated;
         }catch(e){errors.push(displayFileName(path)+": "+e);console.warningln("Import skipped: "+path+" — "+e);}
      }
      if(accepted.length||updated){
         this.invalidatePlan();this.inputFiles=uniqueSorted(this.inputFiles.concat(accepted));this.refreshFrameTabs();
      }
      const msg="Import: "+accepted.length+" new, "+updated+" refreshed, "+ignored+" skipped, "+errors.length+" errors.";
      this.status_Label.text=msg+(accepted.length||updated?"<br/>"+this.status_Label.text:"");
      if(errors.length)new MessageBox(msg+"\n"+errors.slice(0,4).join("\n"),SCRIPT_NAME,StdIcon_Warning,StdButton_Ok).execute();
   };

   function captureFrameGroupExpansion(trees, previous) {
      const expansion = previous || {};
      Object.keys(trees).forEach(function(type) {
         const tree = trees[type];
         for (let ni = 0; ni < tree.numberOfChildren; ++ni) {
            const node = tree.child(ni);
            const label = node.text(0).replace(/ \(\d+\)$/, "");
            expansion[type + "|" + label] = node.expanded;
         }
      });
      return expansion;
   }

   function sharedFolder(paths){
      let prefix="";
      for(let i=0;i<paths.length;++i){
         const path=paths[i];
         if(!i)prefix=path.slice(0,path.lastIndexOf("/")+1);
         while(prefix.length>1&&path.indexOf(prefix)!==0)prefix=prefix.slice(0,prefix.lastIndexOf("/",prefix.length-2)+1);
         if(prefix.length<=1)return "";
      }
      return prefix;
   }
   PipelineDialog.prototype.refreshFrameTabs = function () {
      const expansion = captureFrameGroupExpansion(this.frameTrees, this.frameGroupExpansion || {});
      this.frameGroupExpansion = expansion;
      let grouped = {};
      for (let typeIndex = 0; typeIndex < FRAME_TAB_TYPES.length; ++typeIndex) {
         const clearType = FRAME_TAB_TYPES[typeIndex];
         grouped[clearType] = {};
         this.frameTrees[clearType].clear();
      }

      for (let fileIndex = 0; fileIndex < this.inputFiles.length; ++fileIndex) {
         const listedPath = this.inputFiles[fileIndex];
         const listedKey = listedPath.toLowerCase();
         let destinationType = "OTHER";
         let destinationGroup = "Unreadable files";
         let listedFrame = null;
         let listedError = this.scanErrors[listedKey] || "";
         if (this.frameCache[listedKey] !== undefined) {
            listedFrame = this.frameCache[listedKey];
            destinationType = libraryTab(listedFrame);
            destinationGroup = (suspectLight(listedFrame)?"Light in calibration folder | ":"")+(listedFrame.libraryExcluded?"Excluded | ":"")+(listedFrame.frameType==="DARK_FLAT"?"For flats | ":"")+(listedFrame.isMaster?"Master | ":"")+frameGroupLabel(listedFrame)+(sessionOf(listedFrame)?" | "+sessionLabel(sessionOf(listedFrame)):"");
         }
         if (grouped[destinationType][destinationGroup] === undefined)
            grouped[destinationType][destinationGroup] = [];
         grouped[destinationType][destinationGroup].push({ path: listedPath, frame: listedFrame, error: listedError });
      }

      let countByType = {};
      for (let buildTypeIndex = 0; buildTypeIndex < FRAME_TAB_TYPES.length; ++buildTypeIndex) {
         const buildType = FRAME_TAB_TYPES[buildTypeIndex];
         const buildTree = this.frameTrees[buildType];
         const groupNames = Object.keys(grouped[buildType]);
         groupNames.sort(function (leftGroupName, rightGroupName) {
            const leftGroupFrame = grouped[buildType][leftGroupName][0].frame;
            const rightGroupFrame = grouped[buildType][rightGroupName][0].frame;
            const groupOrder = compareGroupFrames(buildType, leftGroupFrame, rightGroupFrame);
            return groupOrder !== 0 ? groupOrder : leftGroupName.localeCompare(rightGroupName);
         });
         const displayPaths=[];
         groupNames.forEach(n=>grouped[buildType][n].forEach(item=>{
            item.display=resolveInputPath(item.path).replace(/\\/g,"/");
            displayPaths.push(item.display);
         }));
         const prefix=this.shortPaths.checked?sharedFolder(displayPaths):"";
         countByType[buildType] = 0;
         for (let groupIndex = 0; groupIndex < groupNames.length; ++groupIndex) {
            const groupName = groupNames[groupIndex];
            const groupItems = grouped[buildType][groupName];
            groupItems.sort(function (leftItem, rightItem) {
               return leftItem.path.localeCompare(rightItem.path);
            });
            const groupNode = new TreeBoxNode(buildTree);
            groupNode.setText(0, groupName + " (" + String(groupItems.length) + ")");
            const expansionKey = buildType + "|" + groupName;
            groupNode.expanded = expansion[expansionKey] !== undefined ? expansion[expansionKey] : true;
            for (let itemIndex = 0; itemIndex < groupItems.length; ++itemIndex) {
               const groupedItem = groupItems[itemIndex];
               const itemNode = new TreeBoxNode(groupNode);
               itemNode.sourceIdentity=groupedItem.path;
               itemNode.setText(0, groupedItem.display.slice(prefix.length));
               if (groupedItem.frame !== null) {
                  const itemFrame = groupedItem.frame;
                  itemNode.setText(1, itemFrame.filter);
                  itemNode.setText(2, displayNumber(itemFrame.exposureSeconds, 3, " s"));
                  itemNode.setText(3, displayNumber(itemFrame.temperatureC, 1, " C"));
                  itemNode.setText(4, itemFrame.camera);
                  itemNode.setText(5, binningLabel(itemFrame));
                  itemNode.setText(6, (suspectLight(itemFrame)?"Confirm frame type or remove from plan. ":"")+itemFrame.warnings.join("; "));
               } else {
                  itemNode.setText(6, groupedItem.error);
               }
               ++countByType[buildType];
            }
         }
      }

      let cachedFrames = [];
      for (let cachedIndex = 0; cachedIndex < this.inputFiles.length; ++cachedIndex) {
         const cachedFrame = this.frameCache[this.inputFiles[cachedIndex].toLowerCase()];
         if (cachedFrame !== undefined)
            cachedFrames.push(cachedFrame);
      }
      const calibrationPlan = buildCalibrationPlan(cachedFrames);
      this.currentCalibrationPlan = calibrationPlan;
      this.calibrationTree.clear();
      for (const row of calibrationRows(cachedFrames)) {
         const planItem=row.plan,choices=row.lights[0].calibrationOverride||{};
         const planNode=new TreeBoxNode(this.calibrationTree);
         planNode.calRow=row;
         planNode.setText(0,row.session+" | "+planItem.lightGroup);
         planNode.setText(1,String(planItem.lightFrames));
         ["dark","flat","flat-dark","bias"].forEach(function(label,i){
            const paths=row.inputs[["darkPaths","flatPaths","flatDarkPaths","biasPaths"][i]];
            const manual=Object.keys(choices).some(k=>k===label||k.startsWith(label+" "));
            const status=row.inputs.problems.some(p=>p.includes(" "+label+" "))?"Conflict":
               paths.some(p=>row.inputs.masterPaths.includes(p))?"Master":paths.length?String(paths.length):choices[label]==="NONE"?"Off":"—";
            planNode.setText(i+2,status+(manual?" *":""));
         });
         planNode.setText(6, planItem.flatCalibrationMode);
         planNode.setText(7,
            planItem.status === "INCOMPLETE" && planItem.canProcessWithoutFullCalibration ?
               "WARNING (ALLOWED)" : planItem.status);
         planNode.setText(8, planItem.warnings.join("; "));
         if(!planItem.canProcessWithoutFullCalibration){
            planNode.setText(7,"Blocked");planNode.setTextColor(7,0xffff6060);
         }else if (planItem.status === "INCOMPLETE") {
            planNode.setTextColor(7, 0xffffb000);
            planNode.setTextColor(8, 0xffffb000);
         }
      }
      for(let col=0;col<6;++col)this.calibrationTree.adjustColumnWidthToContents(col);
      this.calibrationTree.adjustColumnWidthToContents(6);
      this.calibrationTree.adjustColumnWidthToContents(7);
      this.calibrationTree.adjustColumnWidthToContents(8);
      const integrationPlan = buildIntegrationPlan(
         cachedFrames, calibrationPlan, POINTING_TOLERANCE_ARCMIN);
      this.currentIntegrationPlan = integrationPlan;
      this.refreshingGroupChecks=true;
      this.integrationTree.clear();
      for (let jobIndex = 0; jobIndex < integrationPlan.length; ++jobIndex) {
         const job = integrationPlan[jobIndex];
         const jobNode = new TreeBoxNode(this.integrationTree);
         jobNode.setText(0, job.jobId);
         jobNode.checked=groupIsIncluded(this,job);
         jobNode.checkable=this.disabledFilters.indexOf(job.filter)<0;
         jobNode.integrationJob=job;
         jobNode.setText(1, job.filter+(job.cfaPattern?" (OSC "+job.acquisitionFilter+")":"")+(jobNode.checkable?"":" (off in preview)"));
         jobNode.setText(2, displayNumber(job.exposureSeconds, 3, " s"));
         jobNode.setText(3, String(job.lightFrames));
         jobNode.setText(4, displayNumber(job.centerRaDeg, 5, " deg"));
         jobNode.setText(5, displayNumber(job.centerDecDeg, 5, " deg"));
         jobNode.setText(6, job.calibrationStatus);
         jobNode.setText(7, job.status);
         let jobNotes = [];
         const review=shallowGroupWarning(job,integrationPlan);
         if(review)jobNotes.push(review);
         if(job.pointingSpanArcmin>POINTING_TOLERANCE_ARCMIN)jobNotes.push("REVIEW: pointing drift up to "+job.pointingSpanArcmin.toFixed(1)+" arcmin from first exposure; registration verifies matches.");
         if(!jobNode.checked)jobNotes.push("EXCLUDED: retained in project; not processed or combined");
         if(job.status==="BLOCKED_MASTER_CONFLICT")jobNotes.push(job.calibrationInputs.problems.join("; "));
         else if (job.status === "NEEDS_COORDINATES")
            jobNotes.push("Plate solve before automatic grouping");
         else if (job.status === "BLOCKED_INCOMPATIBLE_LIGHTS")
            jobNotes.push("Resolve incompatible camera or binning metadata");
         else {
            if (job.status === "READY_WITH_PARTIAL_CALIBRATION")
               jobNotes.push("WARNING: use available masters; record and skip missing calibration");
            if (job.integrationMethod === "SINGLE_FRAME_PROMOTION")
               jobNotes.push("WARNING: one frame; promote without averaging or rejection");
            else if (job.integrationMethod === "TWO_FRAME_EQUAL_AVERAGE")
               jobNotes.push("WARNING: two-frame equal average; no pixel rejection");
            if (jobNotes.length === 0)
               jobNotes.push("Calibrate, measure, register, integrate");
         }
         jobNode.setText(8, jobNotes.join("; "));
         if (review || job.status === "READY_WITH_PARTIAL_CALIBRATION" || job.integrationMethod !== "IMAGE_INTEGRATION") {
            jobNode.setTextColor(6, 0xffffb000);
            jobNode.setTextColor(7, 0xffffb000);
            jobNode.setTextColor(8, 0xffffb000);
         }
      }
      this.refreshingGroupChecks=false;
      this.integrationTree.adjustColumnWidthToContents(0);
      this.integrationTree.adjustColumnWidthToContents(6);
      this.integrationTree.adjustColumnWidthToContents(7);
      this.integrationTree.adjustColumnWidthToContents(8);
      this.syncVisiblePages(countByType, calibrationPlan, integrationPlan);

      this.status_Label.text =
         String(this.inputFiles.length) + " files — " +
         "Lights: " + String(countByType.LIGHT) + ", " +
         "Darks: " + String(countByType.DARK) + ", " +
         "Flats: " + String(countByType.FLAT) + ", " +
         "Biases: " + String(countByType.BIAS) + ", " +
         "Unknown/Errors: " + String(countByType.OTHER) + ". " +
         "Proposed integration groups: " + String(integrationPlan.length) + ".";
   };

   PipelineDialog.prototype.selectedFramePaths = function (only) {
      let selected = {};
      for (let selectedTypeIndex = 0; selectedTypeIndex < FRAME_TAB_TYPES.length; ++selectedTypeIndex) {
         if(only!==undefined&&only!==FRAME_TAB_TYPES[selectedTypeIndex])continue;
         const selectedTree = this.frameTrees[FRAME_TAB_TYPES[selectedTypeIndex]];
         for (let rootIndex = 0; rootIndex < selectedTree.numberOfChildren; ++rootIndex) {
            const selectedGroup = selectedTree.child(rootIndex);
            for (let childIndex = 0; childIndex < selectedGroup.numberOfChildren; ++childIndex) {
               const selectedChild = selectedGroup.child(childIndex);
               if (selectedGroup.selected || selectedChild.selected)
                  selected[(selectedChild.sourceIdentity || selectedChild.text(0)).toLowerCase()] = true;
            }
         }
      }
      return selected;
   };

   function planTrace(ui,stage,detail){
      try{
         const root=requireAbsoluteFilesystemPath(ui.project_Edit.text.trim(),"Project folder");
         if(!File.directoryExists(root))return;
         const path=logDirectory(root)+"/AstroHog-plan.log";
         if(stage==="Start"||!ui.planAudit){
            ui.planAudit={started:new Date().toISOString(),environment:betaEnvironment(root),
               files:ui.inputFiles.length,errors:ui.scanErrors,disabled:ui.disabledFilters,excluded:ui.excludedGroupKeys,
               groups:(ui.currentIntegrationPlan||[]).map(j=>[j.jobId,j.status,j.lightPaths.length]),
               frames:ui.inputFiles.map(p=>{const f=ui.frameCache[p.toLowerCase()];
                  return f?[p,f.frameType,f.filter,f.bayerPattern,f.warnings]:[p];}),events:[]};
         }
         ui.planAudit.events.push({stage:stage,detail:detail});
         writeTextFile(path,JSON.stringify(ui.planAudit,null,1));
         return path;
      }catch(e){console.warningln("Plan diagnostics: "+String(e));return "";}
   }
   PipelineDialog.prototype.scanAndSave = function () {
      planTrace(this,"Start",SCRIPT_VERSION);
      if (this.inputFiles.length === 0) {
         (new MessageBox("Add at least one FIT, FITS, FTS or XISF file.", SCRIPT_NAME, StdIcon_Warning, StdButton_Ok)).execute();
         return;
      }
      let projectDir = "";
      try {
         projectDir = requireAbsoluteFilesystemPath(this.project_Edit.text.trim(), "Project folder");
      } catch (pathError) {
         (new MessageBox(String(pathError), SCRIPT_NAME, StdIcon_Warning, StdButton_Ok)).execute();
         return;
      }
      if (!File.directoryExists(projectDir)) {
         (new MessageBox("Choose an existing project folder.", SCRIPT_NAME, StdIcon_Warning, StdButton_Ok)).execute();
         return;
      }

      let prior=null,draft;
      try {
         if(fileExists(projectDir+"/astrohog-project.json")){
            if(!this.currentProjectDirectory||!samePath(projectDir,this.currentProjectDirectory))
               throw Error("Load this existing project before editing its frame library.");
            prior=validateSavedProject(readJson(projectDir+"/astrohog-project.json"));
         }
         draft={disabledFilters:this.disabledFilters.slice(),frames:this.inputFiles.map(p=>this.frameCache[p.toLowerCase()]).filter(Boolean),
            integrationPlan:this.currentIntegrationPlan||[],excludedGroupKeys:this.excludedGroupKeys||[]};
         if(!previewFraming(this,draft,projectDir)){planTrace(this,"Preview closed","No plan saved");return;}
         checkScienceSources(draft,includedIntegrationJobs(draft));
      }catch(e){
         const log=planTrace(this,"Preview failed",[String(e),e.stack||""]);
         (new MessageBox(String(e)+(log?"\nPrivate log: "+log:""),SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();return;
      }

      this.enabled = false;
      processEvents();
      let frames = [];
      let failed = [];let planningLogStarted=false;
      console.show();
      console.writeln("<end><cbr><br><b>" + SCRIPT_NAME + " " + SCRIPT_VERSION + "</b>");
      try {
         beginRunLog(projectDir);planningLogStarted=true;betaSetState("PLANNING");
         betaRun.inputSelection={paths:this.inputFiles.slice(),forcedTypes:this.forcedTypes,rootFolders:this.rootFolders};
         for (let i = 0; i < this.inputFiles.length; ++i) {
            this.status_Label.text = "Scanning " + String(i + 1) + " / " + String(this.inputFiles.length) + "…";
            processEvents();
            try {
               const currentPath = this.inputFiles[i];
               const currentKey = currentPath.toLowerCase();
               const assignedType = this.forcedTypes[currentKey] || null;
               const currentFrame = rescanFrame(currentPath,assignedType,this.frameCache[currentKey]);
               this.frameCache[currentKey] = currentFrame;
               delete this.scanErrors[currentKey];
               frames.push(currentFrame);
            } catch (error) {
               delete this.frameCache[this.inputFiles[i].toLowerCase()];
               this.scanErrors[this.inputFiles[i].toLowerCase()] = String(error);
               failed.push({ path: this.inputFiles[i], error: String(error) });
               console.warningln("<end><cbr>Unable to scan: " + this.inputFiles[i] + " — " + String(error));
            }
         }

         const summary = summarize(frames);
         const calibrationPlan = buildCalibrationPlan(frames);
         const integrationPlan = buildIntegrationPlan(
            frames, calibrationPlan, POINTING_TOLERANCE_ARCMIN);
         const manifest = {
            schemaVersion: PROJECT_SCHEMA_VERSION,
            generator: SCRIPT_NAME,
            generatorVersion: SCRIPT_VERSION,
            createdUtc: (new Date()).toISOString(),
            projectDirectory: projectDir,
            pixInsightVersion: CoreApplication.versionMajor + "." + CoreApplication.versionMinor + "." + CoreApplication.versionRelease,
            sourceMode: "RAW_SUBFRAMES",
            sourceRoots: this.rootFolders,
            disabledFilters:draft.disabledFilters.slice(),
            excludedGroupKeys:(this.excludedGroupKeys||[]).slice(),
            sourceFileLocations: Object.fromEntries(Object.keys(sourceFileLocations).filter(function(key){return frames.some(function(frame){return canonicalPath(frame.path).toLowerCase()===key;});}).map(function(key){return [key,sourceFileLocations[key]];})),
            canvasPolicy: "LOCKED_EXPANDABLE",
            dbePolicy: "PANEL_MASTER_BEFORE_MOSAIC",
            frames: frames,
            failedFiles: failed,
            summary: summary,
            calibrationPlan: calibrationPlan,
            integrationPlan: integrationPlan,
            grouping: {
               folderIndependent: true,
               pointingToleranceArcmin: POINTING_TOLERANCE_ARCMIN,
               namedPanelDriftFraction: NAMED_PANEL_DRIFT_FRACTION,
               plateSolvePolicy: "SOLVE_ONLY_WHEN_COORDINATES_MISSING_THEN_SOLVE_INTEGRATED_MASTERS"
            },
            processing: {
               state: "PLANNED",
               cosmeticCorrection:this.cosmetic_CheckBox.checked,
               tryFlagged:this.tryFlagged_CheckBox.checked,
               localNormalizationEnabled: this.localNormalization_CheckBox.checked,
               cleanupAfterSuccess:this.cleanup_CheckBox.checked,
               betaStoragePolicy:"AFTER_VERIFIED_FINAL_SUCCESS_1",
               calibrationPolicy: "USE_AVAILABLE_AND_WARN",
               resumePolicy: "REUSE_EXISTING_DETERMINISTIC_OUTPUTS",
               errorPolicy: "STOP_CURRENT_RUN"
            },
            pipeline: {
               completedStage: "WBPP_CHUNK_PLANNING",
               nextStage: "WBPP_EXECUTION"
            }
         };
         const manifestPath = projectDir + "/astrohog-project.json";
         if(prior){
            manifest.createdUtc=prior.createdUtc||manifest.createdUtc;
            if(prior.projectMoveHistory)manifest.projectMoveHistory=prior.projectMoveHistory.slice();
            if(prior.mosaicOptions)manifest.mosaicOptions=prior.mosaicOptions;
            integrationPlan.forEach(j=>{
               const prev=prior.integrationPlan.find(k=>k.jobId===j.jobId && integrationGroupKey(k)===integrationGroupKey(j));
               if(prev)["cosmeticRecipe","tryFlaggedRevision","registrationRecoveryRecipe","integrationRepairRecipe","localNormalizationOverride"].forEach(k=>{if(prev[k]!==undefined)j[k]=prev[k];});
            });
            const validKeys=new Set(integrationPlan.map(integrationGroupKey));
            const unmatchedExclusions=manifest.excludedGroupKeys.filter(k=>!validKeys.has(k));
            if(unmatchedExclusions.length){
               const affectedPaths=new Set();
               unmatchedExclusions.forEach(k=>k.split("|").slice(2).forEach(p=>affectedPaths.add(p)));
               const affectedJobs=integrationPlan.filter(j=>j.lightPaths.some(p=>affectedPaths.has(canonicalPath(p).toLowerCase())));
               const answer=(new MessageBox("Panel regrouping changed "+unmatchedExclusions.length+" previous exclusion(s).\n\nPreviously excluded exposures may now belong to: "+(affectedJobs.map(j=>j.jobId).join(", ")||"no remaining group")+".\n\nYes: explicitly restore these changed exclusions and review the new framing before saving. Unchanged exclusions remain excluded.\nNo: cancel without changing the saved plan. If any exposures were rejected for image quality, remove those lights from the frame selection before rebuilding.",SCRIPT_NAME,StdIcon_Question,StdButton_Yes,StdButton_No)).execute();
               if(answer!==StdButton_Yes){betaSetState("CANCELED",new Error("User canceled exclusion migration"));return;}
               manifest.excludedGroupKeys=manifest.excludedGroupKeys.filter(k=>validKeys.has(k));
               if(!previewFraming(this,manifest,projectDir)){betaSetState("CANCELED",new Error("User canceled regrouped framing review"));return;}
            }
            reconcileSavedProject(manifest,projectDir);
            saveJson(projectDir+"/astrohog-project.before-replan.json",prior);
         }
         saveJson(manifestPath, manifest);
         betaSetState("PLANNED");
         this.currentManifest = manifest;
         this.disabledFilters=(manifest.disabledFilters||[]).slice();this.excludedGroupKeys=(manifest.excludedGroupKeys||[]).slice();
         this.currentProjectDirectory = projectDir;
         this.refreshFrameTabs();

         const selectedJobs=includedIntegrationJobs(manifest);
         const readyJobs=selectedJobs.filter(j=>isRunnableJobStatus(j.status)).length;
         this.run_Button.enabled=readyJobs>0&&readyJobs===selectedJobs.length&&failed.length===0;
         planTrace(this,"Saved",{ready:readyJobs,jobs:selectedJobs.map(j=>[j.jobId,j.status]),failed:failed});

         this.status_Label.text =
            "<b>Saved:</b> " + manifestPath + "<br/>" +
            String(frames.length) + " scanned; " + String(summary.warningCount) +
            " metadata warning(s); " + String(failed.length) + " unreadable file(s). " +
            String(readyJobs) + " / " + String(selectedJobs.length) + " selected processing chunk(s) ready.";
         console.writeln("<end><cbr>Project manifest: " + manifestPath);
         console.writeln("<end><cbr>Scanned: " + frames.length + "; warnings: " + summary.warningCount + "; failed: " + failed.length);
      } catch (error) {
         planTrace(this,"Build failed",[String(error),error.stack||"",failed]);
         if(planningLogStarted)betaSetState(betaOutcome(error),error);
         console.criticalln("<end><cbr>*** " + String(error));
         (new MessageBox(String(error)+(planningLogStarted?"\n\nSupport log: "+activeRunLogPath:""), SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
      } finally {
         if(planningLogStarted)endRunLog();
         this.enabled = true;
      }
   };

   PipelineDialog.prototype.runProcessingPlan = function () {
      let resume=false;
      blinkSession={tryFlagged:this.tryFlagged_CheckBox.checked,drafts:new Map(),kept:new Set(),revisions:new Map(),withheld:new Set(),history:[]};
      try{do {
         this.blinkResume=false;
         this.runProcessingAttempt(resume);
         resume=this.blinkResume===true;
      } while(resume);}finally{blinkSession=null;}
   };
   PipelineDialog.prototype.runProcessingAttempt = function (resume) {
      if (this.currentManifest === null || this.currentProjectDirectory.length === 0) {
         (new MessageBox(
            "Build and save the processing plan first.",
            SCRIPT_NAME, StdIcon_Warning, StdButton_Ok)).execute();
         return;
      }

      let jobs=[];this.enabled=false;
      try {
         beginRunLog(this.currentProjectDirectory);writeRunBanner();
         if(blinkSession)betaRun.blinkReviews=blinkSession.history;
         betaPreflight(this);jobs=includedIntegrationJobs(this.currentManifest);
      }catch(error){betaSetState(betaOutcome(error),error);endRunLog();this.enabled=true;this.status_Label.text="Preflight stopped: "+String(error);
         (new MessageBox(String(error)+"\n\nUse Export support report for public issues.\nPrivate log:\n"+activeRunLogPath,SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();return;}

      const confirmation = new MessageBox(
         "Run " + String(jobs.length) + " included processing chunk(s)?\n" +
         String(this.currentManifest.integrationPlan.length-jobs.length)+" group(s) excluded by your selection.\n\n" +
         "Filters: "+outputPlan(jobs.map(j=>j.filter)).mono.join(", ")+"\n"+
         (this.cosmetic_CheckBox.checked?"Hot pixel correction: ON (4 sigma). Uncorrected panels will be rebuilt.\n":"Hot pixel correction: OFF.\n")+
         (blinkSession.tryFlagged?"Trying all questionable subs; registered warnings will be kept.\n":"")+
         "Outputs will be written only inside:\n" + this.currentProjectDirectory + "\n\n" +
         "Missing calibration data is allowed; unavailable calibration stages will be recorded and skipped.\n\n" +
         (this.cleanup_CheckBox.checked?"After verification, remove recorded working images. Originals and masters stay on disk.":"Keep intermediate images. Allow room for working files and PixInsight swap.")+"\n"+
         (this.performance_CheckBox.checked?"Performance sampling via Windows PowerShell is enabled.\n":"")+
         "Compatible outputs will be reused. Private logs include paths and FITS metadata.",
         SCRIPT_NAME, StdIcon_Question, StdButton_Yes, StdButton_No);
      if (!resume && confirmation.execute() !== StdButton_Yes) {betaSetState("CANCELED",new Error("User canceled before processing"));endRunLog();this.enabled=true;return;}

      const manifestPath = projectOutputPath(this.currentProjectDirectory, "astrohog-project.json");
      const progressDialog = new ProcessingProgressDialog(jobs.concat(mosaicProgressJobs(this.currentManifest,{
         generatePreviews:this.previewMosaics_CheckBox.checked,gradientMono:this.gradientMono_CheckBox.checked,gradientColor:this.gradientColor_CheckBox.checked})));
      progressDialog.jobs_Tree.setHeaderText(0,"Chunk / mosaic step");
      progressDialog.jobs_Tree.setHeaderText(1,"Inputs");
      progressDialog.jobs.forEach((j,i)=>{if(j.label)progressDialog.jobNodes[i].setText(0,j.label);});
      let activeJobIndex = -1;
      this.enabled = false;
      progressDialog.startMonitoring();
      console.show();
      let runLogPath = "";
      try {
         runLogPath = runLogCaptureActive?activeRunLogPath:beginRunLog(this.currentProjectDirectory);
      } catch (logError) {
         progressDialog.finishMonitoring(false);
         this.enabled = true;
         (new MessageBox(String(logError), SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
         return;
      }
      const runReportPath = betaSummaryPath(runLogPath);
      const runStartedAt = (new Date()).getTime();
      const selfManifest=this.currentManifest;
      betaSetState("INTEGRATING");
      const runReport = {
         schemaVersion: 1,
         generatorVersion: SCRIPT_VERSION,
         state: "RUNNING",
         startedUtc: (new Date(runStartedAt)).toISOString(),
         runLogPath: runLogPath,
         plannedChunks: jobs.length,
         excludedGroups:this.currentManifest.integrationPlan.filter(function(job){return !groupIsIncluded(selfManifest,job);}).map(function(job){return {jobId:job.jobId,filter:job.filter,inputLights:job.lightPaths.length,exposureSeconds:job.exposureSeconds,reason:job.qualityExclusion?"QUALITY_EXCLUDED":"USER_EXCLUDED"};}),
         chunks: []
      };
      console.noteln("<end><cbr>Persistent run log (.log text file): " + runLogPath);
      console.writeln("<end><cbr><br><b>Executing " + SCRIPT_NAME + " " + SCRIPT_VERSION + "</b>");
      runReport.excludedGroups.forEach(function(group){console.warningln("<end><cbr>"+group.reason+" GROUP: "+group.jobId+" ("+group.inputLights+" x "+group.exposureSeconds+" s); original files and existing masters retained.");});
      checkpointRunReport(runReportPath, runReport);
      checkpointRunLog();
      let continueToMosaic = false;
      try {
         perfStart(this);
         this.currentManifest.processing.cosmeticCorrection=this.cosmetic_CheckBox.checked;
         jobs.forEach(job=>{
            if(this.cosmetic_CheckBox.checked)job.cosmeticRecipe=CC_RECIPE;
            else delete job.cosmeticRecipe;
         });
         this.currentManifest.processing.tryFlagged=blinkSession.tryFlagged;
         prepareFlaggedRevisions(jobs,this.currentProjectDirectory,this.localNormalization_CheckBox.checked,blinkSession.tryFlagged);
         prepareRegistrationRepairs(jobs,this.currentProjectDirectory,this.localNormalization_CheckBox.checked);
         this.currentManifest.processing.state = "RUNNING";
         this.currentManifest.processing.startedUtc = (new Date()).toISOString();
         this.currentManifest.processing.localNormalizationEnabled = this.localNormalization_CheckBox.checked;
         this.currentManifest.processing.calibrationPolicy = "USE_AVAILABLE_AND_WARN";
         this.currentManifest.generatorVersion = SCRIPT_VERSION;
         this.currentManifest.processing.cleanupWorkingImages = this.cleanup_CheckBox.checked;
         this.currentManifest.processing.cleanupAfterSuccess=this.cleanup_CheckBox.checked;
         this.currentManifest.processing.betaStoragePolicy="AFTER_VERIFIED_FINAL_SUCCESS_1";
         this.currentManifest.processing.runLogPath = runLogPath;
         this.currentManifest.processing.runReportPath = runReportPath;
         saveJson(manifestPath, this.currentManifest);

         const reviews=new ReviewQueue(progressDialog,jobs.map((j,i)=>i));
         const finishExcluded=(work,answer)=>{
            while(answer&&answer.applyEdits)answer=answer.applyEdits();
            if(answer===true){
               runReport.state="REVIEW_UPDATED";checkpointRunReport(runReportPath,runReport);betaSetState("REVIEW_UPDATED");
               progressDialog.finishMonitoring(false);progressDialog.hide();this.blinkResume=true;return true;
            }
            progressDialog.finishJob(work.key,work.elapsed,work.reason,false);
            progressDialog.jobNodes[work.key].setText(2,"EXCLUDED");
            progressDialog.jobNodes[work.key].setText(3,work.reason+"; no master produced");
            return false;
         };
         let work;
         while((work=reviews.next())!==null){
            const jobIndex=work.key;
            activeJobIndex = jobIndex;
            if(work.excluded){
               if(finishExcluded(work,work.answer))return;
               continue;
            }
            const job = jobs[jobIndex];
            const jobStartedAt = Date.now()-work.elapsed;
            betaOperation("CHUNK/"+job.jobId,"Starting or checking compatible completed master");
            progressDialog.startJob(jobIndex);
            this.status_Label.text = "Processing " + String(jobIndex + 1) + " / " + String(jobs.length) + ": " + job.jobId;
            processEvents();
            console.writeln("<end><cbr><br><b>Chunk " + String(jobIndex + 1) + " / " + String(jobs.length) + ": " + job.jobId + "</b>");
            job.executionStatus = "RUNNING";
            if(!work.iterator)job.executionStartedUtc = (new Date()).toISOString();
            else progressDialog.jobStartedAt[jobIndex]=jobStartedAt;
            saveJson(manifestPath, this.currentManifest);
            let result;try{const iterator=work.iterator||executeIntegrationJob(
               job, this.currentManifest, this.currentProjectDirectory,
               this.localNormalization_CheckBox.checked,
               progressDialog, jobIndex, flags=>{
                  const data={};data[job.jobId]=flags;
                  if(!this.autoBlink_CheckBox.checked&&!this.proceedBad_CheckBox.checked)return false;
                  const draft=blinkSession.drafts.get(job.jobId)||{choices:new Map()};
                  blinkSession.drafts.set(job.jobId,draft);
                  return reviews.offer(job.jobId,later=>this.reviewSubframes([job.jobId],data,true,draft,later));
               });
               const step=iterator.next(work.answer);
               if(!step.done){
                  job.executionStatus="PENDING";delete job.processingResult;
                  reviews.park(step.value,jobIndex,iterator,jobIndex,Date.now()-jobStartedAt);
                  saveJson(manifestPath,this.currentManifest);continue;
               }
               result=step.value;
               blinkSession.drafts.delete(job.jobId);
            }catch(e){
               if(e.blinkWithheld){
                  blinkSession.withheld.add(job.jobId);job.executionStatus="PENDING";delete job.processingResult;
                  runReport.chunks.push({jobId:job.jobId,status:"SKIPPED_THIS_RUN",inputLights:job.lightPaths.length,reviewSkipped:e.skipped,registeredLights:0});
                  saveJson(manifestPath,this.currentManifest);checkpointRunReport(runReportPath,runReport);
                  console.warningln(job.jobId+": no lights left after timeout; panel withheld for this run only.");
                  progressDialog.finishJob(jobIndex,Date.now()-jobStartedAt,"Skipped this run",false);
                  progressDialog.jobNodes[jobIndex].setText(2,"SKIPPED");continue;
               }
               if(e.prestackReviewUpdated){
                  runReport.state="REVIEW_UPDATED";checkpointRunReport(runReportPath,runReport);betaSetState("REVIEW_UPDATED");
                  progressDialog.finishMonitoring(false);progressDialog.hide();this.blinkResume=true;return;
               }
               if(!Array.isArray(e.qualityRejected)||e.qualityRejected.length!==job.lightPaths.length||betaCancelRequested)throw e;
               const why=e.geometryExclusion?"No consistent star match after alternate references":"Insufficient distributed stars";
               const key=integrationGroupKey(job);this.currentManifest.excludedGroupKeys=this.currentManifest.excludedGroupKeys||[];
               if(this.currentManifest.excludedGroupKeys.indexOf(key)<0)this.currentManifest.excludedGroupKeys.push(key);
               this.excludedGroupKeys=this.currentManifest.excludedGroupKeys.slice();
               job.executionStatus="QUALITY_EXCLUDED";job.qualityExclusion=e.qualityRejected;delete job.processingResult;
               runReport.chunks.push({jobId:job.jobId,status:"QUALITY_EXCLUDED",inputLights:job.lightPaths.length,registrationFailures:e.qualityRejected,registeredLights:0});
               saveJson(manifestPath,this.currentManifest);checkpointRunReport(runReportPath,runReport);
               console.warningln("QUALITY EXCLUDED GROUP: "+job.jobId+" — "+why+"; continuing without this footprint.");
               const draft={choices:new Map()};
               const response=this.autoBlink_CheckBox.checked?
                  reviews.offer(job.jobId,later=>this.reviewSubframes([job.jobId],null,false,draft,later)):false;
               if(response&&response.defer){
                  response.task.excluded=true;response.task.reason=why;
                  reviews.park(response.task,jobIndex,null,jobIndex,Date.now()-jobStartedAt);
               }else if(finishExcluded({key:jobIndex,elapsed:Date.now()-jobStartedAt,reason:why},response))return;
               continue;
            }
            job.executionStatus = "COMPLETE";
            job.processingResult = result;
            job.executionElapsedMilliseconds = (new Date()).getTime() - jobStartedAt;
            runReport.chunks.push({
               jobId: job.jobId,
               status: "COMPLETE",
               elapsedMilliseconds: job.executionElapsedMilliseconds,
               reusedCompletedMaster: result.reusedCompletedMaster === true,
               inputLights: job.lightPaths.length,
               registeredLights: result.registeredPaths.length,
               registrationFailures: result.registrationFailures,reviewSkipped:result.reviewSkipped||[],
               calibrationMode: result.calibrationMode,
               calibrationWarnings: result.calibrationWarnings,
               integrationMethod: result.integrationMethod,
               integrationWarnings: result.integrationWarnings,
               masterPath: result.masterPath,
               stages: result.currentRunTimings || []
            });
            saveJson(manifestPath, this.currentManifest);
            checkpointRunReport(runReportPath, runReport);
            checkpointRunLog();
            let monitorWarnings = [];
            if (result.calibrationMode !== "FULL")
               monitorWarnings.push(result.calibrationMode === "NONE" ? "uncalibrated" : "partial calibration");
            if (result.registrationFailures.length > 0)
               monitorWarnings.push(String(result.registrationFailures.length) + " quarantined");
            if (result.registeredPaths.length < 8)
               monitorWarnings.push("small stack; review master");
            progressDialog.finishJob(
               jobIndex, job.executionElapsedMilliseconds, monitorWarnings.join("; "), result.reusedCompletedMaster);
         }

         if(!includedIntegrationJobs(this.currentManifest).length)throw Error("No usable light groups remain after quality screening; no mosaic was produced.");
         this.currentManifest.processing.state = "COMPLETE";
         this.currentManifest.processing.completedUtc = (new Date()).toISOString();
         this.currentManifest.pipeline.completedStage = "PANEL_INTEGRATION";
         this.currentManifest.pipeline.nextStage = "PANEL_ASTROMETRY_AND_MOSAIC";
         runReport.preprocessingState = "COMPLETE";
         runReport.mosaicState = "PENDING";
         runReport.state = "MOSAIC_PENDING";
         runReport.completedUtc = (new Date()).toISOString();
         runReport.elapsedMilliseconds = (new Date()).getTime() - runStartedAt;
         checkpointRunReport(runReportPath, runReport);
         saveJson(manifestPath, this.currentManifest);
         progressDialog.activeJobIndex=-1;
         this.status_Label.text =
            "<b>Processing complete.</b> " + String(runReport.completedChunks) +
            " linear panel master(s) are ready for astrometric validation and mosaic reprojection." +
            "<br/>Run log (.log text file): " + runLogPath;
         console.writeln("<end><cbr><br><b>All processing chunks completed.</b>");
         console.noteln("<end><cbr>Run summary: " + String(runReport.completedChunks) + " chunks; " +
            String(runReport.reusedChunks) + " completed masters reused; " +
            String(runReport.registeredLights) + " registered lights; " +
            String(runReport.quarantinedLights) + " quarantined. Elapsed: " + formatDuration(runReport.elapsedMilliseconds));
         console.noteln("<end><cbr>Stage timing report: " + runReportPath);
         console.writeln("<end><cbr>Persistent run log (.log text file): " + runLogPath);
         console.noteln("<end><cbr>Panel integration complete; continuing automatically to mosaic construction.");
         continueToMosaic = true;
      } catch (error) {
         progressDialog.failJob(activeJobIndex, String(error));
         runReport.state = betaOutcome(error);
         betaSetState(runReport.state,error);
         runReport.failedUtc = (new Date()).toISOString();
         runReport.elapsedMilliseconds = (new Date()).getTime() - runStartedAt;
         runReport.error = String(error);runReport.errorDetails=betaError(error);
         if (activeJobIndex >= 0) {
            jobs[activeJobIndex].executionStatus = "FAILED";
            runReport.failedJobId = jobs[activeJobIndex].jobId;
         }
         checkpointRunReport(runReportPath, runReport);
         this.currentManifest.processing.state = betaOutcome(error);
         this.currentManifest.processing.failedUtc = (new Date()).toISOString();
         this.currentManifest.processing.lastError = String(error);
         this.currentManifest.processing.runLogPath = runLogPath;
         saveJson(manifestPath, this.currentManifest);
         this.status_Label.text = "<b>Processing stopped:</b> " + String(error);
         console.criticalln("<end><cbr>*** Processing stopped: " + String(error));
         endRunLog();
         (new MessageBox(
            String(error) + "\n\nCompleted deterministic outputs were kept. Correct the problem and run the same plan again to resume.\n\n" +
            "Use Export support report for public issues.\nPrivate console log:\n" + runLogPath,
            SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
         if(activeJobIndex>=0 && betaOutcome(error)==="FAILED" && !error.astroHogResourceFailure &&
            (error.qualityRejected || /only the reference registered|no light in this chunk could be registered/i.test(String(error)))){
            const j=jobs[activeJobIndex],extra={};extra[j.jobId]=error.qualityRejected||[];
            if(this.offerSubframeReview([j.jobId],extra)){this.blinkResume=true;progressDialog.hide();}
         }
      } finally {
         // Keep the same persistent console capture open when the one-click
         // workflow continues directly into mosaicing. runMosaics() owns the
         // final close in that case, so the summary and mosaic stage reference
         // one physical .log file instead of two timestamp-adjacent files.
         if (!continueToMosaic)
            endRunLog();
         this.enabled = true;
      }
      if (continueToMosaic) {
         this.status_Label.text = "<b>Panel integration complete.</b> Starting mosaic construction automatically.";
         processEvents();
         try{this.runMosaics(runLogPath,progressDialog);}
         finally{if(runLogCaptureActive)endRunLog();}
      }
   };

   // ---- AstroHogStorage.jsh (inlined standalone build) ----
   // Only exact, recorded products in a completed job's own working folders
   // are eligible. No recursive deletion and no removal of source frames.
   function cleanupCandidates(job, result, manifest, projectDirectory) {
      if (!result || result.status !== "COMPLETE")
         throw new Error("Cleanup requires a completed panel master.");
      if (job.outputSubdirectory !== "wbpp/" + safeKey(job.jobId) || !/^[0-9A-F]{8}$/.test(result.revisionToken))
         throw new Error("Cleanup refused: invalid chunk directory or revision.");
      const expectedDirectory = canonicalPath(projectDirectory + "/" + job.outputSubdirectory +
         "/revisions/" + result.revisionToken);
      if (canonicalPath(result.jobDirectory) !== expectedDirectory ||
          canonicalPath(result.masterPath) !== expectedDirectory + "/master/master_" + safeKey(job.jobId) + ".xisf")
         throw new Error("Cleanup refused: job paths do not match the completed revision.");
      const forbidden = {};
      (manifest.frames || []).forEach(function (frame) { forbidden[canonicalPath(frame.path).toLowerCase()] = true; forbidden[resolveInputPath(frame.path).toLowerCase()] = true; });
      job.lightPaths.concat(job.calibrationInputs.darkPaths, job.calibrationInputs.flatPaths,
         job.calibrationInputs.flatDarkPaths, job.calibrationInputs.biasPaths).forEach(function (path) {
            forbidden[canonicalPath(path).toLowerCase()] = true;
         });
      const eligible = [];
      const recorded = (result.calibratedPaths || []).concat(result.registeredPaths || [],result.preCosmeticPaths||[]);
      for (let index = 0; index < recorded.length; ++index) {
         const path = canonicalPath(recorded[index]);
         const parent = canonicalPath(parentDirectory(path));
         if (!forbidden[path.toLowerCase()] && File.extractExtension(path).toLowerCase() === ".xisf" &&
             (parent === expectedDirectory + "/cosmetic" && /^CC_\d+_[A-F0-9]{8}_cc\.xisf$/.test(displayFileName(path)) ||
              parent === expectedDirectory + "/calibrated" || parent === expectedDirectory + "/registered" ||
              /^rescue_[A-Fa-f0-9]+$/.test(parent.substring(parent.lastIndexOf("/")+1)) &&
              canonicalPath(parentDirectory(parent)) === expectedDirectory + "/registered"))
            eligible.push(path);
      }
      const preliminary = expectedDirectory + "/master/preliminary_" + safeKey(job.jobId) + ".xisf";
      if (!result.integrationAudit && result.preliminaryMasterPath === preliminary && !forbidden[preliminary.toLowerCase()])
         eligible.push(preliminary);
      return uniqueSorted(eligible);
   }

   function cleanupCompletedJob(job, result, manifest, projectDirectory) {
      const candidates = cleanupCandidates(job, result, manifest, projectDirectory).filter(fileExists);
      if (candidates.length === 0)
         return;
      // Decode the saved master before discarding reproducible working images.
      let checked = [];
      try {
         checked = ImageWindow.open(resolveInputPath(result.masterPath));
         if (!checked || checked.length !== 1 || !(checked[0].mainView.image.width > 0))
            throw new Error("Cannot verify saved master before cleanup: " + result.masterPath);
      } finally {
         for (let closeIndex = 0; checked && closeIndex < checked.length; ++closeIndex)
            checked[closeIndex].forceClose();
      }
      const auditPath = chunkLogDirectory(projectDirectory,job,result.revisionToken)+"/cleanup-state.json";
      const audit = { status: "RUNNING", startedUtc: (new Date()).toISOString(),
         masterPath: result.masterPath, candidates: candidates, removed: [], failures: [] };
      saveJson(auditPath, audit);
      for (let deleteIndex = 0; deleteIndex < candidates.length; ++deleteIndex) {
         try {
            File.remove(candidates[deleteIndex]);
            if (fileExists(candidates[deleteIndex]))
               throw new Error("File remains after removal");
            audit.removed.push(candidates[deleteIndex]);
         } catch (deleteError) {
            audit.failures.push({ path: candidates[deleteIndex], error: String(deleteError) });
         }
         saveJson(auditPath, audit);
      }
      audit.status = audit.failures.length ? "COMPLETE_WITH_WARNINGS" : "COMPLETE";
      audit.completedUtc = (new Date()).toISOString();
      saveJson(auditPath, audit);
      result.storageCleanup = { auditPath: auditPath, removedFiles: audit.removed.length, failures: audit.failures };
      console.noteln("<end><cbr>Storage cleanup: " + job.jobId + "; removed " + audit.removed.length +
         " working images; retained master, rejection maps, normalization data and sources.");
      if (audit.failures.length)
         console.warningln("<end><cbr>Some intermediates could not be removed. See " + auditPath);
      checkpointRunLog();
   }
   // ---- end AstroHogStorage.jsh ----
   // ---- AstroHogMosaicStage.jsh (inlined standalone build) ----
   // Native astrometry and conventional mosaic previews. Scientific overlap
   // weights and DBE are deliberately not represented as implemented here.
   // Sky-plane degrees: +x east, +y north. TAN forward/inverse; handles RA wrap.
   function framingSky(ra,dec,x,y){
      const r=Math.PI/180,d=dec*r,u=x*r,v=y*r,q=Math.cos(d)-v*Math.sin(d);
      return [(ra+Math.atan2(u,q)/r+360)%360,Math.atan2(Math.sin(d)+v*Math.cos(d),Math.hypot(u,q))/r];
   }
   function framingPlane(o,p){
      const r=Math.PI/180,a=(p[0]-o[0])*r,d=p[1]*r,b=o[1]*r,z=Math.sin(b)*Math.sin(d)+Math.cos(b)*Math.cos(d)*Math.cos(a);
      if(!(z>0.01))return null;
      return [-Math.cos(d)*Math.sin(a)/(z*r),-(Math.cos(b)*Math.sin(d)-Math.sin(b)*Math.cos(d)*Math.cos(a))/(z*r)];
   }
   function framingTile(h,j,f,override){
      const k=h.keywords,num=n=>{const t=k[n];return t==null||!String(t).trim()?NaN:Number(String(t).replace(/'/g,'').trim().replace(/[dD]/,'E'));};
      const w=h.width,b=h.height,cd=['CD1_1','CD1_2','CD2_1','CD2_2'].map(num);
      let ra=num('CRVAL1'),dec=num('CRVAL2'),px=num('CRPIX1'),py=num('CRPIX2'),a=cd[0],z=cd[1],c=cd[2],d=cd[3],method='TAN header';
      const pc=['PC1_1','PC1_2','PC2_1','PC2_2'].map(num);
      if(!cd.some(Number.isFinite)&&pc.some(Number.isFinite)){
         const dx=num('CDELT1'),dy=num('CDELT2');
         a=dx*(isFinite(pc[0])?pc[0]:1);z=dx*(pc[1]||0);
         c=dy*(pc[2]||0);d=dy*(isFinite(pc[3])?pc[3]:1);
      }
      if(!([ra,dec,px,py,a,z,c,d].every(Number.isFinite)&&Math.abs(a*d-z*c)>1e-16&&String(k.CTYPE1).indexOf('RA---TAN')>=0&&String(k.CTYPE2).indexOf('DEC--TAN')>=0)){
         ra=j.centerRaDeg;dec=j.centerDecDeg;
         const sx=override>0?override:206.264806*num('XPIXSZ')/num('FOCALLEN'),sy=override>0?override:(num('YPIXSZ')>0?206.264806*num('YPIXSZ')/num('FOCALLEN'):sx);
         if(!Number.isFinite(ra)||!Number.isFinite(dec)||!(sx>0&&sy>0&&isFinite(sx)&&isFinite(sy)))throw Error('missing pointing or pixel scale');
         const key=['CROTA2','CROTA1','CROTA','POSANGLE','POSANG','ROTATANG','ROTANGLE','ROTATION','ROTPOSN','ROTATOR'].find(n=>isFinite(num(n)));
         let angle=key?num(key):0;
         method=key?key+' '+angle+' deg (estimate)':'assumed north-up';
         angle*=Math.PI/180;
         a=-sx*Math.cos(angle)/3600;c=sx*Math.sin(angle)/3600;z=sy*Math.sin(angle)/3600;d=sy*Math.cos(angle)/3600;px=(w+1)/2;py=(b+1)/2;
      }
      if(!(w>0&&b>0)||Math.abs(dec)>90)throw Error('invalid dimensions or coordinates');
      function distortion(prefix,u,v){
         const ord=num(prefix+'_ORDER');let total=0;if(method!=='TAN header'||!Number.isInteger(ord)||ord<2||ord>9)return 0;
         for(let i=0;i<=ord;++i)for(let l=0;l<=ord-i;++l){const coeff=num(prefix+'_'+i+'_'+l);if(isFinite(coeff))total+=coeff*Math.pow(u,i)*Math.pow(v,l);}
         return total;
      }
      const corners=[[.5,.5],[w+.5,.5],[w+.5,b+.5],[.5,b+.5]].map(pt=>{const u=pt[0]-px,v=pt[1]-py,U=u+distortion('A',u,v),V=v+distortion('B',u,v);const x=a*U+z*V,y=c*U+d*V;return framingSky(ra,dec,x,y);});
      return {filter:j.filter,id:j.jobId,label:f.object&&f.object!=='UNKNOWN'?f.object:j.jobId,count:j.lightPaths.length,method:method,corners:corners};
   }
   function framingCoverage(polys,names,x0,x1,y0,y1,resolution){
      const dx=Math.max(x1-x0,y1-y0,1e-10)/(resolution||96),dy=dx,nx=Math.max(1,Math.ceil((x1-x0)/dx)),ny=Math.max(1,Math.ceil((y1-y0)/dy)),cells=[],count=names.map(()=>0);
      function inside(p,x,y){let odd=false;for(let i=0,j=p.length-1;i<p.length;j=i++){
         const a=p[i],b=p[j];if((a[1]>y)!==(b[1]>y)&&x<(b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0])odd=!odd;
      }return odd;}
      for(let r=0;r<ny;r++)for(let c=0;c<nx;c++){const x=x0+c*dx,y=y0+r*dy,hit=names.map(()=>false);
         polys.forEach(q=>{const k=names.indexOf(q.t.filter.toUpperCase());if(k>=0&&!hit[k]&&inside(q.p,x+.5*dx,y+.5*dy))hit[k]=true;});
         if(hit.some(Boolean)){cells.push({x:x,y:y,index:r*nx+c,hit:hit});hit.forEach((v,i)=>{if(v)count[i]++;});}
      }return {dx:dx,dy:dy,nx:nx,ny:ny,cells:cells,count:count};
   }
   function estimateFramingCrop(g,xmin,ymin,rotate){
      const mask={width:g.nx,height:g.ny,block:1,data:new Uint8Array(g.nx*g.ny)};
      g.cells.forEach(cell=>{if(cell.hit.every(Boolean))mask.data[cell.index]=1;});
      const axis={area:0,mode:"AXIS_ALIGNED"},h=new Uint32Array(g.nx),stack=new Int32Array(g.nx);
      for(let y=0;y<g.ny;++y)updateCoverageRectangle(h,stack,mask.data,y*g.nx,g.nx,y,axis);
      if(!axis.area)return null;
      axis.originalWidth=g.nx;axis.originalHeight=g.ny;
      const r=rotate?selectRotationCrop(mask,axis,null):axis;
      return [[0,0],[r.width,0],[r.width,r.height],[0,r.height]].map(v=>{
         const p=cropSourcePoint(r,v[0],v[1]);return [xmin+p.x*g.dx,ymin+p.y*g.dy];});
   }
   function framingSVG(tiles,skips,rotate){
      if(!tiles.length)throw Error('No plottable light groups. '+skips.join('; '));
      const esc=t=>String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      const o=tiles[0].corners[0],polys=[],bounds=[];
      tiles.forEach(t=>{const pts=t.corners.map(p=>framingPlane(o,p));if(pts.some(p=>!p||!p.every(Number.isFinite))){skips.push(t.id+': outside preview projection');return;}polys.push({t:t,p:pts});pts.forEach(p=>bounds.push(p));});
      if(!bounds.length)throw Error('No footprints on preview projection.');
      const names=['R','G','B','SII','HA','OIII'].filter(n=>polys.some(q=>q.t.filter.toUpperCase()===n));
      const xmin=Math.min(...bounds.map(p=>p[0])),xmax=Math.max(...bounds.map(p=>p[0])),ymin=Math.min(...bounds.map(p=>p[1])),ymax=Math.max(...bounds.map(p=>p[1]));
      const scale=Math.min(235/Math.max(.001,xmax-xmin),174/Math.max(.001,ymax-ymin));
      // Compare all groups on one projected sky grid; identical OBJECT names need not mean identical pointings.
      const grid=framingCoverage(polys,names,xmin,xmax,ymin,ymax);
      const crop=skips.length?null:estimateFramingCrop(grid,xmin,ymin,rotate);
      const legend=['#ff9583','#75de98','#8db4ff','#f6ba74','#fc929e','#66dcdf'],H=72+235*Math.ceil(names.length/3)+Math.min(skips.length,8)*16+45;
      const svg=['<svg xmlns="http://www.w3.org/2000/svg" width="840" height="'+H+'" viewBox="0 0 840 '+H+'"><rect width="840" height="'+H+'" fill="#15202b"/><g font-family="sans-serif" fill="white"><text x="18" y="30" font-size="21">Mosaic framing by filter</text><text x="18" y="54" font-size="13">'+(crop?'Dashed white: estimated common crop':skips.length?'Crop estimate unavailable: incomplete framing data':'No shared crop resolved at preview scale')+'</text><g transform="translate(810 46)" stroke="white" fill="none"><path d="M0 0 V-24 m-4 5 4 -5 4 5 M0 0 H-24 m5 -4 -5 4 5 4"/></g><g font-size="12"><text x="805" y="17">N</text><text x="773" y="50">E</text></g>'];
      const labels=[];names.forEach((n,i)=>{let col=i%3,row=Math.floor(i/3),ox=col*280,oy=row*235+69;const pts=p=>p.map(v=>[ox+139+(v[0]-(xmin+xmax)/2)*scale,oy+120+(v[1]-(ymin+ymax)/2)*scale]);
         const entries=polys.filter(q=>q.t.filter.toUpperCase()===n);
         svg.push('<rect x="'+(ox+6)+'" y="'+oy+'" width="268" height="224" fill="#20303d"/><text x="'+(ox+15)+'" y="'+(oy+22)+'">'+n+' · '+entries.reduce((v,q)=>v+q.t.count,0)+' lights</text>');
         const poly=q=>pts(q.p).map(p=>p.join(',')).join(' ');
         // Render amber from footprint polygons at any zoom; do not quantize gaps to the crop-estimation grid.
         const mask='missing-'+i;
         svg.push('<mask id="'+mask+'" maskUnits="userSpaceOnUse" x="'+(ox+6)+'" y="'+oy+'" width="268" height="224"><rect x="'+(ox+6)+'" y="'+oy+'" width="268" height="224" fill="white"/>'+
            entries.map(q=>'<polygon points="'+poly(q)+'" fill="black"/>').join('')+'</mask>');
         svg.push('<g mask="url(#'+mask+')">'+polys.filter(q=>q.t.filter.toUpperCase()!==n).map(q=>'<polygon points="'+poly(q)+'" fill="#e1a348" fill-opacity=".52"/>').join('')+'</g>');
         svg.push('<text x="'+(ox+15)+'" y="'+(oy+218)+'" font-size="11">'+(grid.cells.length?(100*grid.count[i]/grid.cells.length).toFixed(1)+'% of planned sky':'Coverage unresolved')+'</text>');
         entries.forEach(q=>{let id=labels.indexOf(q.t.label);if(id<0){id=labels.length;labels.push(q.t.label);}const pp=pts(q.p),cx=pp.reduce((s,p)=>s+p[0],0)/4,cy=pp.reduce((s,p)=>s+p[1],0)/4;
         svg.push('<g><title>'+esc(q.t.id+' · '+q.t.label+' · '+q.t.count+' lights')+'</title><polygon points="'+pp.map(p=>p.join(',')).join(' ')+'" fill="'+legend[i]+'" fill-opacity=".12" stroke="'+legend[i]+'"/><text x="'+cx+'" y="'+cy+'" text-anchor="middle" fill="white">'+(id+1)+'</text></g>');});
         if(crop)svg.push('<polygon points="'+pts(crop).map(p=>p.join(',')).join(' ')+'" fill="none" stroke="white" stroke-width="2" stroke-dasharray="5 4"/>');
      });
      const foot=72+235*Math.ceil(names.length/3);
      svg.push('<text x="18" y="'+(foot+10)+'" font-size="12">'+esc(labels.map((l,i)=>(i+1)+': '+l).join('   ·   ').slice(0,123))+'</text><text x="18" y="'+(foot+30)+'" font-size="12">'+skips.length+' skipped.</text>');
      skips.slice(0,8).forEach((v,i)=>svg.push('<text x="18" y="'+(foot+47+i*16)+'" font-size="11">'+esc(v).slice(0,110)+'</text>'));return svg.join('')+'</g></svg>';
   }
   function zoomableFramingPage(svg){
      const style='<style>html,body{margin:0;height:100%;background:#15202b;color:#fff;font:13px sans-serif}body{display:flex;flex-direction:column}#view{flex:1;min-height:0}svg{display:block;width:100%;height:100%;cursor:grab;touch-action:none}svg:active{cursor:grabbing}</style>';
      return '<!doctype html><meta charset="utf-8">'+style+'<div id="view">'+svg+'</div>'+
         '<script>(function(){var s=document.querySelector("svg"),v=s.viewBox.baseVal,b=[v.x,v.y,v.width,v.height],drag=null;'+
         'function paint(){s.setAttribute("viewBox",b.join(" "));}function scale(k,x,y){var w=b[2]*k;if(w<15||w>1680)return;b[0]+=(x-b[0])*(1-k);b[1]+=(y-b[1])*(1-k);b[2]=w;b[3]*=k;paint();}'+
         'var initial=b.slice();s.ondblclick=function(){drag=null;b=initial.slice();paint();};'+
         'function pos(e){var p=s.createSVGPoint();p.x=e.clientX;p.y=e.clientY;return p.matrixTransform(s.getScreenCTM().inverse());}'+
         's.addEventListener("wheel",function(e){e.preventDefault();var p=pos(e);scale(e.deltaY<0?.8:1.25,p.x,p.y);},{passive:false});'+
         's.addEventListener("pointerdown",function(e){if(e.button!==0)return;drag=pos(e);s.setPointerCapture(e.pointerId);});'+
         's.addEventListener("pointermove",function(e){if(!drag)return;var p=pos(e);b[0]+=drag.x-p.x;b[1]+=drag.y-p.y;paint();});'+
         's.addEventListener("pointerup",function(){drag=null;});s.addEventListener("pointercancel",function(){drag=null;});})();</script>';
   }

   function previewFraming(ui,m,projectDir){
      const frames={},disabled=new Set(m.disabledFilters||[]);
      m.frames.forEach(f=>{frames[f.path]=f;});
      const names=Array.from(new Set(m.integrationPlan.map(j=>j.filter)));
      const rows=includedIntegrationJobs(Object.assign({},m,{disabledFilters:[]})).map(j=>{
         try{
            const p=j.lightPaths[0],h=betaHeader(resolveInputPath(p));
            return {job:j,tile:framingTile(h,j,frames[p]||{},Number(ui.scale_Edit.text))};
         }catch(e){return {job:j,error:j.jobId+': '+e};}
      });
      const dir=projectOutputPath(projectDir,'maps'),out=dir+'/FramingPreview.svg';
      const dlg=new Dialog;dlg.windowTitle='Mosaic framing preview';dlg.sizer=new VerticalSizer;dlg.sizer.margin=8;dlg.sizer.spacing=6;
      const bar=new HorizontalSizer;bar.spacing=8;
      const title=new Label(dlg);title.text=rows.some(r=>r.job.cfaPattern)?'Run channels (Bayer → RGB):':'Run filters:';bar.add(title);
      names.forEach(n=>{
         const box=new CheckBox(dlg);box.text=n;box.checked=!disabled.has(n);
         box.toolTip='Select all included '+n+' groups. Individual exclusions are preserved.';
         box.onCheck=function(on){if(on)disabled.delete(n);else disabled.add(n);refresh();};
         bar.add(box);
      });
      bar.addStretch();dlg.sizer.add(bar);
      let chart=null,svg='',count=0,decision='Window closed or Escape',canBuild=false;
      const buttons=new HorizontalSizer;buttons.spacing=8;
      const back=new PushButton(dlg);back.text='Back to frames';
      back.onClick=function(){decision='Back';dlg.done(StdDialogCode_Cancel);};
      const build=new PushButton(dlg);build.text='Build && Save Plan';
      build.onClick=function(){
         if(!canBuild||!count)return;
         decision='Build';
         planTrace(ui,'Build requested',{groups:count});
         dlg.done(StdDialogCode_Ok);
      };
      buttons.add(build);buttons.add(back);buttons.addStretch();dlg.sizer.add(buttons);
      try{
         chart=new WebView(dlg);chart.setMinSize(compactUI?300:480,compactUI?160:320);
         dlg.sizer.add(chart,100);
      }catch(e){chart=null;console.warningln('Inline framing preview: '+String(e));}
      const info=new Label(dlg);info.wordWrapping=true;dlg.sizer.add(info);
      function refresh(){
         const active=rows.filter(r=>!disabled.has(r.job.filter));
         const tiles=active.filter(r=>r.tile).map(r=>r.tile),skips=active.filter(r=>r.error).map(r=>r.error);
         count=active.length;build.enabled=count>0;svg='';
         let msg='Select a filter with at least one included group.';
         if(count)try{msg=count+' groups selected. Outputs: '+outputPlan(active.map(r=>r.job.filter)).all.join(', ');}
         catch(e){msg=String(e)+" Go back, select the affected group on Lights and click Set filter, or uncheck it here.";build.enabled=false;}
         try{if(tiles.length)svg=framingSVG(tiles,skips,ui.rotateCrop_CheckBox.checked);}
         catch(e){skips.push(String(e));}
         if(count&&!svg)msg+=' No preview available. '+skips.slice(0,2).join('; ');
         if(chart)try{chart.setHTML(svg?zoomableFramingPage(svg):'<body style="background:#15202b"></body>');}
         catch(e){chart.visible=false;chart=null;console.warningln(String(e));}
         if(!chart&&svg){ensureDirectory(dir);writeTextFile(dir+'/FramingPreview-draft.svg',svg);msg+=' Open '+dir+'/FramingPreview-draft.svg';}
         canBuild=!!build.enabled;
         planTrace(ui,"Preview",{message:msg,enabled:build.enabled,skips:skips,
            groups:tiles.map(t=>[t.id,t.method,t.corners])});
         info.text=msg;
      }
      refresh();dlg.adjustToContents();dlg.resize(compactUI?610:870,compactUI?430:680);
      const dialogResult=dlg.execute();
      planTrace(ui,'Preview decision',{action:decision,result:String(dialogResult),enabled:canBuild,count:count});
      if(decision!=='Build'||!canBuild||!count)return false;
      if(!svg&&(new MessageBox('Build without a framing preview?',SCRIPT_NAME,StdIcon_Warning,StdButton_Yes,StdButton_No)).execute()!==StdButton_Yes)return false;
      if(svg){ensureDirectory(dir);writeTextFile(out,svg);writeTextFile(dir+'/FramingPreview.html',zoomableFramingPage(svg));}
      m.disabledFilters=names.filter(n=>disabled.has(n));return true;
   }

   function mosaicPanelList(manifest, projectDirectory) {
      if (!manifest || !Array.isArray(manifest.integrationPlan) || !manifest.integrationPlan.length)
         throw new Error("Load a saved project or complete a processing plan first.");
      const panels = [], seen = new Map();
      for (let index = 0; index < manifest.integrationPlan.length; ++index) {
         const job = manifest.integrationPlan[index];
         if(!groupIsIncluded(manifest,job))continue;
         const revision = jobRevisionToken(job, manifest.processing.localNormalizationEnabled);
         const directory = canonicalPath(projectDirectory + "/" + job.outputSubdirectory + "/revisions/" + revision);
         const result = completedJobResult(job, directory, revision);
         if (!result)
            throw new Error("Panel integration is incomplete: " + job.jobId + ". Run Pipeline first.");
         job.lightPaths.forEach(path=>claimExposure(seen,job,path));
         panels.push({ jobId: job.jobId, filter: job.filter, exposureSeconds: job.exposureSeconds, revision: revision,
            registeredCount:result.registeredPaths.length, masterPath: result.masterPath, ra: job.centerRaDeg, dec: job.centerDecDeg,
            originalReferencePath: result.originalReferencePath ||
               (result.calibratedPaths && job.lightPaths[result.calibratedPaths.indexOf(result.referencePath)]) || "",
            registeredPaths: result.registeredPaths.slice(),
            referencePath: result.referencePath || "",
            lightPaths: job.lightPaths.slice() });
      }
      if(!panels.length)throw new Error("No processing groups are included for mosaic assembly.");
      return panels;
   }

   function requireAstrometry(window) {
      if (!window.hasAstrometricSolution)
         window.regenerateAstrometricSolution();
      if (!window.hasAstrometricSolution)
         throw new Error("Image has no native astrometric solution: " + window.filePath);
      const metadata = new AstrometricMetadata;
      metadata.ExtractMetadata(window);
      if (!metadata.projection || !metadata.ref_I_G_linear || !(metadata.resolution > 0) ||
          !isFinite(metadata.resolution) || !(metadata.width > 0) || !(metadata.height > 0))
         throw new Error("Image has incomplete astrometric metadata: " + window.filePath);
      const sky = metadata.Convert_I_RD(new Point(metadata.width / 2, metadata.height / 2));
      if (!sky || !isFinite(sky.x) || !isFinite(sky.y))
         throw new Error("Astrometric center is invalid: " + window.filePath);
      return metadata;
   }

   function normalizedSolverScaleArcsec(value) {
      if (!(value > 0) || !isFinite(value))
         return 0;
      // Three decimals are much tighter than ImageSolver needs and keep
      // deterministic cache identities stable between WCS-derived runs.
      return Math.round(value * 1000) / 1000;
   }

   function headerImageScaleArcsec(path) {
      const format = new FileFormat(File.extractExtension(path), true, false);
      if (format.isNull)
         return 0;
      const instance = new FileFormatInstance(format);
      try {
         const descriptions = instance.open(resolveInputPath(path), "verbosity 0");
         if (!descriptions || descriptions.length < 1)
            return 0;
         const map = keywordMap(instance.keywords || []);
         const focalMm = numberKeyword(map, ["FOCALLEN", "FOCAL", "FOCLEN", "FOCALLENGTH"]);
         const pixelMicron = numberKeyword(map, ["XPIXSZ", "PIXSIZE", "PIXELSIZE", "XPIXSIZE"]);
         if (!(focalMm > 0) || !(pixelMicron > 0))
            return 0;
         return normalizedSolverScaleArcsec(206.264806247 * pixelMicron / focalMm);
      } catch (error) {
         return 0;
      } finally {
         if (instance.isOpen)
            instance.close();
      }
   }

   function resolveMosaicScaleArcsec(panels, overrideScaleArcsec) {
      if (overrideScaleArcsec > 0)
         return { value: normalizedSolverScaleArcsec(overrideScaleArcsec), source: "manual override" };

      // Prefer an actual WCS solution over telescope/header estimates. One
      // solved panel is enough because all panels in a project share the same
      // optical train and detector geometry.
      for (let index = 0; index < panels.length; ++index) {
         let windows = [];
         try {
            windows = ImageWindow.open(resolveInputPath(panels[index].masterPath));
            if (!windows || windows.length !== 1)
               continue;
            if (!windows[0].hasAstrometricSolution)
               windows[0].regenerateAstrometricSolution();
            if (windows[0].hasAstrometricSolution) {
               const metadata = requireAstrometry(windows[0]);
               const scale = normalizedSolverScaleArcsec(metadata.resolution * 3600);
               if (scale > 0)
                  return { value: scale, source: "WCS in " + panels[index].jobId };
            }
         } catch (error) {
            // Continue to header-based fallbacks.
         } finally {
            for (let closeIndex = 0; windows && closeIndex < windows.length; ++closeIndex)
               windows[closeIndex].forceClose();
         }
      }

      // If no master is solved yet, use the original acquisition metadata.
      // This avoids relying on ImageSolver's looser generic header guess.
      for (let panelIndex = 0; panelIndex < panels.length; ++panelIndex) {
         const paths = panels[panelIndex].lightPaths || [];
         for (let pathIndex = 0; pathIndex < paths.length; ++pathIndex) {
            const scale = headerImageScaleArcsec(paths[pathIndex]);
            if (scale > 0)
               return { value: scale, source: "focal length/pixel size in " + displayFileName(paths[pathIndex]) };
         }
      }

      return { value: 0, source: "ImageSolver metadata fallback" };
   }

   function setCatalogSolverSeed(solver, window, panel, scaleArcsec) {
      let sky=null,source="";
      // A target-name/header RA/DEC need not describe the frame center. Extract
      // the center through WCS itself, even if its parity still needs solving.
      if(window.hasAstrometricSolution) {
         try {
            const metadata=requireAstrometry(window);
            sky=metadata.Convert_I_RD(new Point(window.mainView.image.width/2,window.mainView.image.height/2));
            if(!sky || !isFinite(sky.x) || !isFinite(sky.y) || Math.abs(sky.y)>90)sky=null;
            else source="WCS image-center pixel";
         }catch(error){console.warningln("<end><cbr>Cannot extract WCS center hint: "+error);}
      }
      if(!sky && typeof panel.ra==="number" && isFinite(panel.ra) && typeof panel.dec==="number" &&
         isFinite(panel.dec) && Math.abs(panel.dec)<=90){sky=new Point(panel.ra,panel.dec);source="parsed planned pointing";}
      if(!sky && typeof solver.metadata.ra==="number" && isFinite(solver.metadata.ra) &&
         typeof solver.metadata.dec==="number" && isFinite(solver.metadata.dec) && Math.abs(solver.metadata.dec)<=90) {
         sky=new Point(solver.metadata.ra,solver.metadata.dec);source="initialized image metadata fallback";
      }
      if(!sky)throw new Error("Missing valid pointing coordinates for "+panel.jobId);
      solver.metadata.ra=((sky.x%360)+360)%360;
      solver.metadata.dec=sky.y;
      if(scaleArcsec>0){solver.metadata.useFocal=false;solver.metadata.resolution=scaleArcsec/3600;}
      if(!(solver.metadata.resolution>0))throw new Error("Missing image scale for "+panel.jobId+". Enter arcsec/pixel in the mosaic options.");
      console.noteln("<end><cbr>Catalog solve seed for "+panel.jobId+": RA="+solver.metadata.ra.toFixed(6)+
         " deg, Dec="+solver.metadata.dec.toFixed(6)+" deg; "+source+" (catalog verification still required)");
      return source;
   }

   // Prefer the actual grid reference, then sample distinct observing dates.
   // If timestamps are absent, sample dispersed positions in the saved list.
   function recoveryCandidates(panel,exists){
      const out=[],groups={},keys=[],unique={};
      const ref=panel.referencePath;
      if(ref&&exists(ref)){out.push(ref);unique[ref]=true;}
      (panel.registeredPaths||[]).forEach(function(path){
         if(!path||unique[path]||!exists(path))return;
         unique[path]=true;
         const name=path.split(/[\\/]/).pop();
         const m=name.match(/(20[0-9]{2})[-_]?([01][0-9])[-_]?([0-3][0-9])[T_ -]([0-2][0-9])/);
         const k=m?m[1]+m[2]+m[3]:"undated";
         if(!groups[k]){groups[k]=[];keys.push(k);}
         groups[k].push(path);
      });
      keys.sort();
      let slots=5-out.length;
      if(keys.length>slots)keys.splice(0,keys.length,...Array.from({length:slots},(_,i)=>keys[Math.round(i*(keys.length-1)/(slots-1))]));
      // Round-robin across dates, spreading picks within each date.
      const picks={};keys.forEach(k=>picks[k]=[]);
      for(let pass=0;out.length<5;pass++){
         let added=false;
         keys.forEach(function(k){
            const g=groups[k],used=picks[k];if(out.length>=5||used.length===g.length)return;
            let best=-1,score=-1;
            for(let i=0;i<g.length;i++){if(used.indexOf(i)>=0)continue;
               const d=used.length?Math.min.apply(null,used.map(n=>Math.abs(i-n))):g.length-Math.abs(i-(g.length-1)/2);
               if(d>score){best=i;score=d;}}
            used.push(best);out.push(g[best]);added=true;
         });
         if(!added)break;
      }
      return out;
   }
   function verifyRecoveryGrid(ref,master){
      const a=ref.mainView.image,b=master.mainView.image,w=a.width,h=a.height;
      const size=Math.min(512,Math.floor(w/3),Math.floor(h/3)); if(size<80)return false;
      let good=0,count=0,centroids=0,tightTotal=0;
      for(let y=1;y<=3;++y)for(let x=1;x<=3;++x){
         const x0=Math.floor((w-size)*(x-1)/2),y0=Math.floor((h-size)*(y-1)/2);
         const r=new Rect(x0,y0,x0+size,y0+size);
         const pairs=psfOverlapStars(readImageSamples(a,r,0),readImageSamples(b,r,0),size,size).offsets;
         const tight=pairs.filter(p=>Math.hypot(p.dx,p.dy)<=1).length;
         centroids+=pairs.length;tightTotal+=tight;
         if(tight>=2 && tight>=0.75*pairs.length){++good;count+=tight;}
         processEvents();if(betaCancelRequested)throw Error("User canceled grid verification");
      }
      console.noteln("Recovery grid check: "+count+" subpixel stellar matches in "+good+" / 9 qualifying regions; measurable centroid pairs="+centroids+", within one pixel="+tightTotal+".");
      return good>=3 && count>=12;
   }
   // The acquisition target may lie well away from the registered image center.
   function catalogRecoverySeeds(nativeRA,nativeDec,hints,limit){
      const result=[];
      [{ra:nativeRA,dec:nativeDec}].concat(hints).forEach(function(p){
         if(result.length>=limit||!Number.isFinite(p.ra)||!Number.isFinite(p.dec)||Math.abs(p.dec)>90)return;
         const ra=((p.ra%360)+360)%360;
         if(result.some(q=>Math.min(Math.abs(ra-q.ra),360-Math.abs(ra-q.ra))<.001&&Math.abs(p.dec-q.dec)<.001))return;
         result.push({ra:ra,dec:p.dec});
      });
      return result;
   }
   function solveMosaicPanel(panel, solvedDirectory, scaleArcsec) {
      const repair=panel.directMasterRepair===true;
      const destination=panel.gridCheck?solvedDirectory+"/verified_grid51":repair?solvedDirectory+"/direct_master_repair4":solvedDirectory;
      ensureDirectory(destination);
      const output = destination + "/" + safeKey(panel.jobId) + "_" + panel.revision + "_ast.xisf";
      const done = output + ".json";
      let windows = [],solutionSource=repair?"DIRECT_MASTER_REPAIR_4":"DIRECT_MASTER";
      try {
         if (fileExists(output) && fileExists(done)) {
            const saved = readJson(done);
            if (saved.masterPath === panel.masterPath && saved.scaleArcsec === scaleArcsec &&
                saved.astrometryRecipe === "CATALOG_SOLVE_WCS_CENTER_HINT_3" && (!repair||(saved.solutionSource==="DIRECT_MASTER_REPAIR_4"||saved.solutionSource==="REGISTERED_GRID_CATALOG_RECOVERY_5"))) {
               // Deterministic sidecar + existing solved product is authoritative on resume.
               // Avoid reopening every large XISF simply to re-parse a solution we already
               // generated. Any damaged cache file will still fail when it is actually used.
               return output;
            }
         }
         windows = ImageWindow.open(resolveInputPath(panel.masterPath));
         if (!windows || windows.length !== 1) throw new Error("Cannot open panel: " + panel.masterPath);
         const window = windows[0];
         // Inherited WCS is a pointing hint, not proof of correct pixel parity.
         // Catalog verification is mandatory; otherwise a mirrored inherited
         // solution can place correct stars at incorrect canvas coordinates.
         {
            const solver = new ImageSolver;
            if (typeof solver.initialize !== "function" || typeof solver.solveImage !== "function")
               throw new Error("Update PixInsight ImageSolver to the 1.9.4-compatible version.");
            solver.initialize(window, false);
            setCatalogSolverSeed(solver,window,panel,scaleArcsec);
            solver.solverCfg.useActive = true;
            solver.solverCfg.generateErrorImg = false;
            solver.solverCfg.showStars = false;
            solver.solverCfg.showStarMatches = false;
            solver.solverCfg.showDistortion = false;
            solver.solverCfg.showSimplifiedSurfaces = false;
            solver.solverCfg.generateDistortModel = false;
            solver.solverCfg.distortionCorrection = true;
            // Retain the installed ImageSolver's catalog configuration.
            // Its solver throws on failure; it does not return a Boolean.
            try {
               solver.solveImage(window);
            } catch (solveError) {
               if(betaCancelRequested)throw solveError;
               // Registered frames are on the integration reference grid. Catalog solve
               // each candidate independently; never copy another filter's WCS blindly.
               const candidates=panel.gridCheck?recoveryCandidates(panel,fileExists):[panel.referencePath].concat(panel.registeredPaths||[]).filter(function(p,i,a){return p&&a.indexOf(p)===i&&fileExists(p);});
               if(panel.gridCheck)console.noteln("Recovery candidates for "+panel.jobId+" (reference and dispersed registered frames): "+JSON.stringify(candidates));
               const seeds=[];
               if(panel.originalReferencePath&&fileExists(panel.originalReferencePath))try{
                  const m=metadataFromFile(panel.originalReferencePath,null);
                  if(isFinite(m.rightAscensionDeg)&&m.rightAscensionDeg!==null&&isFinite(m.declinationDeg)&&m.declinationDeg!==null)
                     seeds.push({ra:m.rightAscensionDeg,dec:m.declinationDeg});
               }catch(e){console.warningln("Raw reference pointing unavailable: "+e);}
               (panel.recoverySeeds||[]).forEach(function(v){seeds.push(v);});
               seeds.push({ra:panel.ra,dec:panel.dec});
               let recovered=false,triedMeasuredCenter=false;
               if(panel.gridCheck){
                  const attempted=[{ra:solver.metadata.ra,dec:solver.metadata.dec}];
                  for(const hint of seeds){
                     if(attempted.length>=4)break;
                     if(!Number.isFinite(hint.ra)||!Number.isFinite(hint.dec)||
                        attempted.some(v=>Math.abs(v.ra-hint.ra)<.001&&Math.abs(v.dec-hint.dec)<.001))continue;
                     attempted.push(hint);
                     try{const direct=new ImageSolver;direct.initialize(window,false);direct.solverCfg=solver.solverCfg;
                        setCatalogSolverSeed(direct,window,panel,scaleArcsec);direct.metadata.ra=hint.ra;direct.metadata.dec=hint.dec;
                        console.noteln("Direct master retry: "+panel.jobId+" at "+hint.ra+", "+hint.dec);
                        direct.solveImage(window);requireAstrometry(window);solutionSource="DIRECT_MASTER_REPAIR_4";recovered=true;break;
                     }catch(e){if(betaCancelRequested)throw e;console.warningln("Direct master retry failed: "+e);}
                  }
               }
               for(let i=0;i<Math.min(5,candidates.length)&&!recovered;++i){
                  let rw=[];
                  try{
                     rw=ImageWindow.open(resolveInputPath(candidates[i]));
                     if(rw.length!==1)throw Error("Cannot open registered recovery frame");
                     const ref=rw[0];
                     if(ref.mainView.image.width!==window.mainView.image.width||ref.mainView.image.height!==window.mainView.image.height)throw Error("Recovery frame dimensions differ");
                     const sharedGrid=!panel.gridCheck||verifyRecoveryGrid(ref,window);
                     if(!sharedGrid)console.warningln("Recovery frame may supply a catalog pointing hint, but its grid cannot be transferred: "+candidates[i]);
                     const initial=new ImageSolver;initial.initialize(ref,false);
                     setCatalogSolverSeed(initial,ref,panel,scaleArcsec);
                     const candidateSeeds=catalogRecoverySeeds(initial.metadata.ra,initial.metadata.dec,seeds,3);
                     for(let j=0;j<candidateSeeds.length&&!recovered;++j){
                        if(betaCancelRequested)throw Error("User canceled astrometry recovery");
                        try{
                           const rs=new ImageSolver;rs.initialize(ref,false);rs.solverCfg=solver.solverCfg;
                           setCatalogSolverSeed(rs,ref,panel,scaleArcsec);
                           const seed=candidateSeeds[j];
                           rs.metadata.ra=seed.ra;rs.metadata.dec=seed.dec;
                           console.noteln("Catalog recovery "+panel.jobId+": "+candidates[i]+" seed "+rs.metadata.ra+", "+rs.metadata.dec);
                           rs.solveImage(ref);
                           const md=requireAstrometry(ref);
                           if(panel.gridCheck&&!triedMeasuredCenter){
                              const center=md.Convert_I_RD(new Point(ref.mainView.image.width/2,ref.mainView.image.height/2));
                              if(center&&Number.isFinite(center.x)&&Number.isFinite(center.y)&&Math.abs(center.y)<=90){
                                 triedMeasuredCenter=true;
                                 try{
                                    const direct=new ImageSolver;direct.initialize(window,false);direct.solverCfg=solver.solverCfg;
                                    setCatalogSolverSeed(direct,window,panel,scaleArcsec);
                                    direct.metadata.ra=((center.x%360)+360)%360;direct.metadata.dec=center.y;
                                    console.noteln("Direct master retry using catalog-solved exposure center: "+panel.jobId+" at "+direct.metadata.ra+", "+center.y);
                                    direct.solveImage(window);requireAstrometry(window);
                                    recovered=true;solutionSource="DIRECT_MASTER_REPAIR_4";break;
                                 }catch(e){if(betaCancelRequested)throw e;console.warningln("Direct solve at measured center failed: "+e);}
                              }
                           }
                           if(!sharedGrid)break;
                           md.SaveKeywords(window,false);md.SaveProperties(window);window.regenerateAstrometricSolution();requireAstrometry(window);
                           recovered=true;solutionSource="REGISTERED_GRID_CATALOG_RECOVERY_5";
                        }catch(e){if(betaCancelRequested)throw e;console.warningln("Catalog recovery attempt failed: "+e);}
                     }
                  }finally{rw.forEach(function(w){w.forceClose();});}
               }
               if(recovered){
                  requireAstrometry(window);
                  if(!window.saveAs(output,false,false,true,false))throw Error("Cannot save recovered panel: "+output);
                  saveJson(done,{masterPath:panel.masterPath,scaleArcsec:scaleArcsec,astrometryRecipe:"CATALOG_SOLVE_WCS_CENTER_HINT_3",solutionSource:solutionSource,completedUtc:(new Date()).toISOString()});
                  return output;
               }
               if(repair){const failed=new Error(panel.jobId+": targeted astrometric repair failed: "+solveError+". Inspect the integrated master in Blink; if its stars are blurred or doubled, use Advanced options > Developer tools > Rebuild One Chunk with Integration Checks for this chunk only. Existing products retained.");failed.reviewJobIds=[panel.jobId];failed.astrometricRepairJobId=panel.jobId;throw failed;}
               solutionSource="REFERENCE_TRANSFER";
               if (!panel.originalReferencePath || !fileExists(panel.originalReferencePath)){
                  const err=new Error(panel.jobId+": "+solveError+"; original registration reference unavailable for astrometric recovery.");
                  err.reviewJobIds=[panel.jobId];throw err;
               }
               console.warningln("<end><cbr>Master solve failed for "+panel.jobId+"; recovering on the original registration reference: "+panel.originalReferencePath);
               let referenceWindows=[];
               try {
                  referenceWindows=ImageWindow.open(resolveInputPath(panel.originalReferencePath));
                  if(referenceWindows.length!==1) throw new Error("Cannot open original registration reference");
                  const reference=referenceWindows[0];
                  if(reference.mainView.image.width!==window.mainView.image.width ||
                     reference.mainView.image.height!==window.mainView.image.height)
                     throw new Error("Reference/master dimensions differ; refusing astrometry transfer");
                  { // Recovery references also require a fresh catalog solve.
                     const referenceSolver=new ImageSolver;
                     referenceSolver.initialize(reference,false);
                     setCatalogSolverSeed(referenceSolver,reference,panel,scaleArcsec);
                     referenceSolver.solverCfg=solver.solverCfg;
                     referenceSolver.solveImage(reference);
                  }
                  const metadata=requireAstrometry(reference);
                  metadata.SaveKeywords(window,false);
                  metadata.SaveProperties(window);
                  window.regenerateAstrometricSolution();
                  requireAstrometry(window);
               } catch(recoveryError) {
                  const failure=new Error(panel.jobId+": master solve failed ("+solveError+"); reference recovery failed ("+recoveryError+"). Completed integrations were retained.");
                  failure.reviewJobIds=[panel.jobId];
                  failure.confirmedFieldMismatch=
                     String(solveError).trim()==="Error: Failed to perform the initial field alignment." &&
                     String(recoveryError).trim()==="Error: Failed to perform the initial field alignment.";
                  throw failure;
               } finally {
                  referenceWindows.forEach(function(w){w.forceClose();});
               }
            }
         }
         requireAstrometry(window);
         if (!window.saveAs(output, false, false, true, false))
            throw new Error("Cannot save solved panel: " + output);
         saveJson(done, { masterPath: panel.masterPath, scaleArcsec: scaleArcsec,
            astrometryRecipe:"CATALOG_SOLVE_WCS_CENTER_HINT_3",solutionSource:solutionSource,completedUtc: (new Date()).toISOString() });
         return output;
      } finally {
         for (let closeIndex = 0; windows && closeIndex < windows.length; ++closeIndex)
            windows[closeIndex].forceClose();
      }
   }

   const CANVAS_FIELDS = ["centerRA", "centerDec", "resolution", "rotation", "projection",
      "projectionOriginMode", "projectionOriginRA", "projectionOriginDec", "width", "height"];

   function canvasBoundsOverflow(bounds,width,height) {
      return bounds&&[bounds.x0,bounds.y0,bounds.x1,bounds.y1].every(Number.isFinite)&&
         (bounds.x0<-.5||bounds.y0<-.5||bounds.x1>width+.5||bounds.y1>height+.5);
   }

   function checkCanvasBounds(bounds, width, height) {
      // Half-pixel tolerance accounts for the native reprojection convention.
      if (!bounds || !isFinite(bounds.x0) || !isFinite(bounds.y0) ||
          !isFinite(bounds.x1) || !isFinite(bounds.y1) ||
          bounds.x0 < -0.5 || bounds.y0 < -0.5 || bounds.x1 > width + 0.5 || bounds.y1 > height + 0.5)
         throw new Error("Invalid panel bounds or panel outside recomputed mosaic canvas. Check solved astrometry; preprocessing retained.");
   }

   function boundsRecord(bounds) {
      return { x0: Number(bounds.x0), y0: Number(bounds.y0), x1: Number(bounds.x1), y1: Number(bounds.y1) };
   }

   function canvasBoundsMap(saved) {
      const map = {};
      const entries = saved && Array.isArray(saved.panelBounds) ? saved.panelBounds : [];
      for (let index = 0; index < entries.length; ++index) {
         const entry = entries[index];
         if (entry && typeof entry.path === "string" && entry.bounds)
            map[canonicalPath(entry.path).toLowerCase()] = entry.bounds;
      }
      return map;
   }

   function mosaicCanvas(solvedPaths, canvasPath, rebuild) {
      const engine = new MosaicByCoordinatesEngine;
      engine.files = solvedPaths;
      let saved = !rebuild && fileExists(canvasPath) ? relocatedCompletedState(readJson(canvasPath),parentDirectory(parentDirectory(canvasPath))) : null;
      let trustedBounds = null;
      let needsMetadata = true;

      if (saved) {
         if (saved.schemaVersion !== 1 && saved.schemaVersion !== 2)
            throw new Error("Unsupported mosaic canvas version.");
         CANVAS_FIELDS.forEach(function (key) {
            if (typeof saved[key] !== "number" || !isFinite(saved[key]))
               throw new Error("Invalid canvas field: " + key);
            engine[key] = saved[key];
         });
         if (engine.width < 1 || engine.height < 1 || engine.resolution <= 0)
            throw new Error("Invalid saved canvas dimensions or resolution.");
         engine.centerCoordsAuto = engine.resolutionAuto = engine.rotationAuto = false;
         engine.projectionAuto = engine.dimensionsAuto = false;

         if (saved.schemaVersion >= 2) {
            trustedBounds = canvasBoundsMap(saved);
            needsMetadata = solvedPaths.some(function (path) {
               const b = trustedBounds[canonicalPath(path).toLowerCase()];
               return !b || !isFinite(b.x0) || !isFinite(b.y0) || !isFinite(b.x1) || !isFinite(b.y1);
            });
         }
         if (needsMetadata && engine.LoadMetadataCache() !== 0)
            throw new Error("Cannot read solved panel metadata.");
      } else {
         engine.rotationAuto = false;
         engine.rotation = 0;
         engine.CalculateAutoParameters();
      }

      const reference = engine.CreateMetadata(engine.width, engine.height);
      // Correct the centerRa/centerRA capitalization difference in upstream
      // versions of CreateMetadata. The projection itself uses centerRA.
      reference.ra = engine.centerRA;
      reference.dec = engine.centerDec;
      if (engine.width * engine.height > 1000000000)
         throw new Error("Mosaic exceeds one billion pixels. Check image scale and pointing metadata.");

      const panelBounds = [];
      if (!needsMetadata && trustedBounds) {
         for (let index = 0; index < solvedPaths.length; ++index) {
            const path = canonicalPath(solvedPaths[index]);
            const b = trustedBounds[path.toLowerCase()];
            if(saved&&canvasBoundsOverflow(b,engine.width,engine.height)){
               console.warningln("Canvas expansion required by "+solvedPaths[index]+": "+JSON.stringify(boundsRecord(b))+"; old dimensions "+engine.width+" x "+engine.height+". Rebuilding geometry; compatible preprocessing and solves retained.");
               return mosaicCanvas(solvedPaths,canvasPath,true);
            }
            checkCanvasBounds(b, engine.width, engine.height);
            panelBounds.push({ path: path, bounds: boundsRecord(b) });
         }
         console.noteln("<end><cbr>Trusted saved astrometric canvas bounds reused; skipped solved-panel metadata reload.");
      } else {
         for (let index = 0; index < solvedPaths.length; ++index) {
            const b = ImageReprojection.reprojectedBounds(reference, engine.Metadata(index), new Point(-0.5));
            if(saved&&canvasBoundsOverflow(b,engine.width,engine.height)){
               console.warningln("Canvas expansion required by "+solvedPaths[index]+": "+JSON.stringify(boundsRecord(b))+"; old dimensions "+engine.width+" x "+engine.height+". Rebuilding geometry; compatible preprocessing and solves retained.");
               return mosaicCanvas(solvedPaths,canvasPath,true);
            }
            checkCanvasBounds(b, engine.width, engine.height);
            panelBounds.push({ path: canonicalPath(solvedPaths[index]), bounds: boundsRecord(b) });
         }
      }

      const upgraded = { schemaVersion: 2, panelBounds: panelBounds };
      CANVAS_FIELDS.forEach(function (key) { upgraded[key] = engine[key]; });
      if (!saved || saved.schemaVersion !== 2 || JSON.stringify(saved.panelBounds || []) !== JSON.stringify(panelBounds)) {
         if(rebuild&&fileExists(canvasPath))saveJson(canvasPath+".before-expansion.json",readJson(canvasPath));
         saveJson(canvasPath, upgraded);
      }
      saved = upgraded;

      console.noteln("<end><cbr>Locked mosaic canvas: " + engine.width + " x " + engine.height +
         "; " + (engine.resolution * 3600).toFixed(4) + " arcsec/pixel");
      return { metadata: reference, specification: saved,
         boundsByPath: canvasBoundsMap(saved),
         interpolation: engine.pixelInterpolation, clamping: engine.clampingThreshold };
   }

   function mosaicCacheDifferences(saved,expected) {
      return Object.keys(expected).filter(function(key){return JSON.stringify(saved[key])!==JSON.stringify(expected[key]);});
   }

   function sameMosaicCache(saved, expected) {
      return mosaicCacheDifferences(saved,expected).length===0;
   }

   function canvasGeometrySpecification(canvas) {
      // Keep this identical to the v0.10 schema-1 canvas serialization so the
      // new architecture can reuse already-generated 0.10.x projections.
      const geometry = { schemaVersion: 1 };
      CANVAS_FIELDS.forEach(function (key) { geometry[key] = canvas.specification[key]; });
      return geometry;
   }

   const PROJECTION_LAYOUT_VERSION = "PANEL_LOCAL_BOUNDS_B61_V1";

   // Projections are stored panel-local: only the canvas rows/columns a panel
   // can touch, plus a feather margin. The canvas-space origin is recorded in
   // the sidecar JSON. Pixels outside the stored rectangle are exactly zero,
   // identical to a full-canvas projection, so readers can zero-fill freely.
   function panelLocalRectFromBounds(bounds, specification) {
      if (!bounds || ![bounds.x0, bounds.y0, bounds.x1, bounds.y1].every(function (v) { return isFinite(v); }))
         throw new Error("No reprojected panel bounds are available.");
      const margin = FINAL_MOSAIC_FEATHER_PIXELS + 8;
      const x0 = Math.max(0, Math.floor(Math.min(bounds.x0, bounds.x1)) - margin);
      const y0 = Math.max(0, Math.floor(Math.min(bounds.y0, bounds.y1)) - margin);
      const x1 = Math.min(specification.width, Math.ceil(Math.max(bounds.x0, bounds.x1)) + margin);
      const y1 = Math.min(specification.height, Math.ceil(Math.max(bounds.y0, bounds.y1)) + margin);
      if (x1 <= x0 || y1 <= y0) throw new Error("Empty reprojected panel bounds.");
      return { x0: x0, y0: y0, x1: x1, y1: y1, width: x1 - x0, height: y1 - y0 };
   }

   function projectionLocalRect(path, fallbackWidth, fallbackHeight) {
      let saved = null;
      try { if (fileExists(path + ".json")) saved = readJson(path + ".json"); } catch (e) {}
      const local = saved && saved.localProjection;
      if(saved && saved.projectionLayout===PROJECTION_LAYOUT_VERSION &&
         (!local || ![local.x0,local.y0,local.x1,local.y1].every(Number.isInteger) ||
          local.x0<0 || local.y0<0 || local.x1<=local.x0 || local.y1<=local.y0 ||
          !saved.canvas || local.x1>saved.canvas.width || local.y1>saved.canvas.height))
         throw new Error("Invalid panel-local geometry: "+path);
      if (local && [local.x0, local.y0, local.x1, local.y1].every(function (v) { return Number.isInteger(v); }) &&
          local.x1 > local.x0 && local.y1 > local.y0)
         return { x0: local.x0, y0: local.y0, x1: local.x1, y1: local.y1, width: local.x1 - local.x0, height: local.y1 - local.y0 };
      // Full-canvas legacy projections have no local-origin field.
      if (isFinite(fallbackWidth) && isFinite(fallbackHeight) && fallbackWidth > 0 && fallbackHeight > 0)
         return { x0: 0, y0: 0, x1: fallbackWidth, y1: fallbackHeight, width: fallbackWidth, height: fallbackHeight };
      throw new Error("Projection geometry sidecar is missing or invalid: " + path);
   }

   function croppedWindowCopy(sourceWindow, rect, imageId) {
      const sourceImage = sourceWindow.mainView.image;
      sourceImage.selectedRect = new Rect(rect.x0, rect.y0, rect.x1, rect.y1);
      const crop = new ImageWindow(1, 1, 1, 32, true, false, uniqueViewId(imageId));
      try {
         crop.mainView.beginProcess(UndoFlag_NoSwapFile);
         try { crop.mainView.image.assign(sourceImage); }
         finally { crop.mainView.endProcess(); }
         if (crop.mainView.image.width !== rect.width || crop.mainView.image.height !== rect.height)
            throw new Error("Panel-local projection crop has unexpected dimensions.");
         return crop;
      } catch(e){crop.forceClose();throw e;}
   }

   function reprojectPanel(input, output, canvas) {
      const geometry = canvasGeometrySpecification(canvas);
      const expected = { inputPath: input, canvas: geometry, projectionLayout: PROJECTION_LAYOUT_VERSION };
      if (fileExists(output) && fileExists(output + ".json") &&
          sameMosaicCache(readJson(output + ".json"), expected)) return output;
      let opened = [], projected = null, local = null;
      try {
         opened = ImageWindow.open(resolveInputPath(input));
         if (!opened || opened.length !== 1) throw new Error("Cannot open solved panel: " + input);
         const metadata = requireAstrometry(opened[0]);
         const warp = new ImageReprojection(canvas.interpolation, canvas.clamping, "_canvas");
         projected = betaNative(warp,"ImageReprojection",function(){return warp.reprojectedImage(canvas.metadata, opened[0], new Point(-0.5));});
         if (!projected || projected.isNull) throw new Error("Reprojection produced no image.");
         const rect = panelLocalRectFromBounds(
            ImageReprojection.reprojectedBounds(canvas.metadata, metadata, new Point(-0.5)), canvas.specification);
         local = croppedWindowCopy(projected, rect, "AH_PROJECTION_LOCAL");
         if (!local.saveAs(output, false, false, true, false)) throw new Error("Cannot save reprojected panel: " + output);
         saveJson(output + ".json", Object.assign({}, expected, { localProjection: rect }));
         return output;
      } finally {
         if (local && !local.isNull) local.forceClose();
         if (projected && !projected.isNull) projected.forceClose();
         for (let closeIndex = 0; opened && closeIndex < opened.length; ++closeIndex) opened[closeIndex].forceClose();
      }
   }

   // Labels: 0=finite zero, 1=finite signal, 2=nonfinite, 3=edge padding.
   // A zero-valued science sample alone cannot tell us whether it was observed.
   // With no upstream integration coverage map, infer padding only from zero
   // components connected to the image exterior. Never interpolate science.
   function inferredInteriorSupport(labels,width,height,trim) {
      if(width<1 || height<1 || labels.length!==width*height)
         throw new Error("Invalid source support dimensions.");
      trim=Math.max(0,Math.floor(trim));
      const stack=[];
      for(let x=0;x<width;++x){
         if(labels[x]===0)stack.push(x);
         const k=(height-1)*width+x;if(labels[k]===0)stack.push(k);
      }
      for(let y=1;y+1<height;++y){
         const k=y*width;if(labels[k]===0)stack.push(k);
         if(labels[k+width-1]===0)stack.push(k+width-1);
      }
      let spans=0;
      while(stack.length){
         const k=stack.pop();if(labels[k]!==0)continue;
         const y=Math.floor(k/width),row=y*width;
         let left=k-row,right=left;
         while(left>0 && labels[row+left-1]===0)--left;
         while(right+1<width && labels[row+right+1]===0)++right;
         for(let x=left;x<=right;++x)labels[row+x]=3;
         // Eight-connected exterior padding: diagonal corners stay outside.
         for(let dy=-1;dy<=1;dy+=2){
            const yy=y+dy;if(yy<0 || yy>=height)continue;
            const next=yy*width;let inRun=false;
            for(let x=Math.max(0,left-1);x<=Math.min(width-1,right+1);++x){
               const zero=labels[next+x]===0;
               if(zero && !inRun)stack.push(next+x);
               inRun=zero;
            }
         }
         if((++spans%8192)===0)processEvents();
      }
      let retainedZeros=0,validPixels=0;
      for(let y=0;y<height;++y)for(let x=0;x<width;++x){
         const k=y*width+x,label=labels[k];
         const valid=x>=trim && y>=trim && x<width-trim && y<height-trim && (label===0 || label===1);
         if(valid){++validPixels;if(label===0)++retainedZeros;}
         labels[k]=valid?1:0;
      }
      return {values:labels,retainedZeros:retainedZeros,validPixels:validPixels};
   }

   function buildInferredSourceSupport(view,trim) {
      const image=view.image,w=image.width,h=image.height,stripe=64;
      if(w<=2*trim || h<=2*trim)throw new Error("Panel is too small for support edge trim.");
      const labels=new Uint8Array(w*h);
      for(let y=0;y<h;y+=stripe){
         const end=Math.min(h,y+stripe),samples=readImageSamples(image,new Rect(0,y,w,end),0);
         for(let k=0;k<samples.length;++k){
            const value=samples[k];
            labels[y*w+k]=typeof value!=="number" || !isFinite(value)?2:(value===0?0:1);
         }
         processEvents();
      }
      const result=inferredInteriorSupport(labels,w,h,trim);
      if(!result.validPixels)throw new Error("No inferred valid source support; source is empty or nonfinite.");
      view.beginProcess(UndoFlag_NoSwapFile);
      try {
         for(let y=0;y<h;y+=stripe){
            const end=Math.min(h,y+stripe);
            writeImageSamples(image,result.values.subarray(y*w,end*w),new Rect(0,y,w,end),0);
            processEvents();
         }
      } finally {view.endProcess();}
      return {retainedInteriorZeroPixels:result.retainedZeros,validPixels:result.validPixels,
         inference:"EDGE_CONNECTED_EXACT_ZERO_PADDING_8_CONNECTED",edgeTrim:trim};
   }

   function projectedPanelSupport(input, output, canvas) {
      const expected={inputPath:input,canvas:canvasGeometrySpecification(canvas),supportRecipe:"SOURCE_EDGE_ZERO_INTERIOR_FINITE_TRIM8_HALF_V3",projectionLayout:PROJECTION_LAYOUT_VERSION};
      if(fileExists(output)&&fileExists(output+".json")&&sameMosaicCache(readJson(output+".json"),expected))return output;
      let opened=[],projected=null,local=null;
      try {
         opened=ImageWindow.open(resolveInputPath(input));
         if(opened.length!==1)throw new Error("Cannot open panel for support reprojection.");
         const metadata=requireAstrometry(opened[0]);
         // Only this in-memory copy becomes a mask; the source file is unchanged.
         const diagnostics=buildInferredSourceSupport(opened[0].mainView,8);
         console.noteln("<end><cbr>Source support: "+JSON.stringify(diagnostics)+"; "+input);
         const warp=new ImageReprojection(canvas.interpolation,canvas.clamping,"_support");
         projected=betaNative(warp,"ImageReprojection",function(){return warp.reprojectedImage(canvas.metadata,opened[0],new Point(-0.5));});
         if(!projected||projected.isNull)throw new Error("Support reprojection produced no image.");
         // Membership threshold, not a demand for numerical equality to unity.
         // The existing source-edge trim and final footprint feather remain.
         pixelMathApplyInPlace("iif($T>=0.5,1,0)",projected.mainView);
         const rect=panelLocalRectFromBounds(
            ImageReprojection.reprojectedBounds(canvas.metadata,metadata,new Point(-0.5)),canvas.specification);
         local=croppedWindowCopy(projected,rect,"AH_SUPPORT_LOCAL");
         if(!local.saveAs(output,false,false,true,false))throw new Error("Cannot save projected support.");
         saveJson(output+".json",Object.assign({},expected,{diagnostics:diagnostics,localProjection:rect}));return output;
      } finally {
         if(local&&!local.isNull)local.forceClose();
         if(projected&&!projected.isNull)projected.forceClose();
         opened.forEach(function(w){if(!w.isNull)w.forceClose();});
      }
   }

   function saveMosaicPreview(paths, outputPath, canvas) {
      // Panel-local projections have per-panel geometry, so GradientMergeMosaic
      // cannot consume them directly. Build a strided coverage-weighted average
      // preview at reduced scale; it remains a visual diagnostic only.
      const C = canvas.specification;
      const factor = Math.max(1, Math.ceil(Math.max(C.width, C.height) / 2400));
      const w = Math.max(1, Math.floor(C.width / factor)), h = Math.max(1, Math.floor(C.height / factor));
      const sum = new Float64Array(w * h), count = new Float64Array(w * h);
      paths.forEach(function (path) {
         const li = projectionLocalRect(path, C.width, C.height);
         let opened = [];
         try {
            opened = ImageWindow.open(resolveInputPath(path));
            if (!opened || opened.length !== 1) throw new Error("Cannot open reprojected panel: " + path);
            const im = opened[0].mainView.image;
            if (im.width !== li.width || im.height !== li.height)
               throw new Error("Reprojected panel does not match its geometry sidecar: " + path);
            const px0 = Math.max(0, Math.floor(li.x0 / factor)), px1 = Math.min(w, Math.ceil(li.x1 / factor));
            for (let py = Math.floor(li.y0 / factor); py < Math.ceil(li.y1 / factor); ++py) {
               if (py < 0 || py >= h) continue;
               const sy = Math.max(li.y0, Math.min(li.y1 - 1, py * factor));
               const row = readImageSamples(im, new Rect(0, sy - li.y0, li.width, sy - li.y0 + 1), 0);
               for (let px = px0; px < px1; ++px) {
                  const sx = px * factor - li.x0;
                  if (sx < 0 || sx >= li.width) continue;
                  const v = row[sx];
                  if (v === 0 || !isFinite(v)) continue;
                  const k = py * w + px; sum[k] += v; ++count[k];
               }
               processEvents();
            }
         } finally { (opened || []).forEach(function (win) { win.forceClose(); }); }
      });
      const win = new ImageWindow(w, h, 1, 32, true, false, uniqueViewId("AH_MOSAIC_PREVIEW"));
      try {
         const pixels = new Float32Array(w * h);
         for (let k = 0; k < pixels.length; ++k) pixels[k] = count[k] > 0 ? sum[k] / count[k] : 0;
         win.mainView.beginProcess(UndoFlag_NoSwapFile);
         try { writeImageSamples(win.mainView.image, pixels, new Rect(0, 0, w, h), 0); }
         finally { win.mainView.endProcess(); }
         if (!win.saveAs(outputPath, false, false, true, false)) throw new Error("Cannot save mosaic preview.");
      } finally { win.forceClose(); }
   }


   function uniqueViewId(prefix) {
      const base = safeKey(prefix || "AH");
      let candidate = base, suffix = 1;
      const existing = windowIds();
      while (existing[candidate] !== undefined)
         candidate = base + "_" + String(suffix++);
      return candidate;
   }

   function applyCanvasMetadataToWindow(window, canvas) {
      if (window.mainView.image.width !== canvas.specification.width ||
          window.mainView.image.height !== canvas.specification.height)
         throw new Error("Mosaic output does not match the locked canvas.");
      window.mainView.beginProcess(UndoFlag_NoSwapFile);
      try {
         canvas.metadata.SaveKeywords(window, false);
         canvas.metadata.SaveProperties(window);
      } finally { window.mainView.endProcess(); }
      window.regenerateAstrometricSolution();
      requireAstrometry(window);
   }

   function pixelMathCreateGrayImage(expression, width, height, imageId, targetView) {
      const previous = windowIds();
      const process = new PixelMath;
      process.expression = expression;
      process.expression1 = "";
      process.expression2 = "";
      process.expression3 = "";
      process.useSingleExpression = true;
      process.symbols = "";
      process.generateOutput = true;
      process.singleThreaded = false;
      process.use64BitWorkingImage = false;
      process.rescale = false;
      process.rescaleLower = 0;
      process.rescaleUpper = 1;
      process.truncate = false;
      process.truncateLower = 0;
      process.truncateUpper = 1;
      process.createNewImage = true;
      process.showNewImage = true;
      process.newImageId = imageId;
      process.newImageWidth = width;
      process.newImageHeight = height;
      process.newImageAlpha = false;
      process.newImageColorSpace = processEnum(PixelMath,"Gray");
      process.newImageSampleFormat = processEnum(PixelMath,"f32");
      if (!targetView)
         throw new Error("PixelMath requires a concrete target view while generating " + imageId + ".");
      if (!betaNative(process,betaValue(function(){return process.constructor.name;}),function(){return process.executeOn(targetView, false);})) {
         newWindows(previous).forEach(function(window){window.forceClose();});
         throw new Error("PixelMath failed while generating " + imageId + ".");
      }
      const created = newWindows(previous);
      if (!created || created.length !== 1) {
         (created || []).forEach(function(window){window.forceClose();});
         throw new Error("PixelMath did not create the expected output image: " + imageId);
      }
      return created[0];
   }

   function chooseReferenceExposureSeconds(group) {
      const counts = {};
      let bestExposure = null;
      let bestCount = -1;
      for (let index = 0; index < group.length; ++index) {
         const exposure = group[index].exposureSeconds;
         if (!(exposure > 0) || !isFinite(exposure))
            continue;
         const key = exposureKey(exposure);
         counts[key] = (counts[key] || 0) + 1;
         const count = counts[key];
         if (bestExposure === null || count > bestCount || (count === bestCount && exposure > bestExposure)) {
            bestExposure = exposure;
            bestCount = count;
         }
      }
      return bestExposure;
   }

   function exposureNormalizationScale(exposureSeconds, referenceExposureSeconds) {
      if (!(referenceExposureSeconds > 0) || !isFinite(referenceExposureSeconds) ||
          !(exposureSeconds > 0) || !isFinite(exposureSeconds))
         return 1;
      const scale = referenceExposureSeconds / exposureSeconds;
      if (!(scale > 0) || !isFinite(scale))
         return 1;
      return scale;
   }

   function numericMedian(values) {
      if (!values || values.length === 0) return NaN;
      const copy = values.slice().sort(function (a, b) { return a - b; });
      const middle = Math.floor(copy.length / 2);
      return (copy.length & 1) ? copy[middle] : 0.5 * (copy[middle - 1] + copy[middle]);
   }

   function leastSquaresAffine(xs, ys, indices) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0, count = 0;
      for (let k = 0; k < indices.length; ++k) {
         const index = indices[k], x = xs[index], y = ys[index];
         if (!isFinite(x) || !isFinite(y)) continue;
         sx += x; sy += y; sxx += x * x; sxy += x * y; ++count;
      }
      if (count < 32) return null;
      const denominator = count * sxx - sx * sx;
      if (!isFinite(denominator) || Math.abs(denominator) < 1.0e-20) return null;
      const scale = (count * sxy - sx * sy) / denominator;
      const offset = (sy - scale * sx) / count;
      if (!isFinite(scale) || !isFinite(offset)) return null;
      return { scale: scale, offset: offset, count: count };
   }

   function robustAffineFit(xs, ys) {
      if (!xs || !ys || xs.length !== ys.length || xs.length < 128)
         return null;
      let active = [];
      for (let i = 0; i < xs.length; ++i)
         if (isFinite(xs[i]) && isFinite(ys[i])) active.push(i);
      let fit = leastSquaresAffine(xs, ys, active);
      if (!fit) return null;

      for (let iteration = 0; iteration < 4; ++iteration) {
         const residuals = [];
         for (let k = 0; k < active.length; ++k) {
            const i = active[k];
            residuals.push(ys[i] - (fit.scale * xs[i] + fit.offset));
         }
         const center = numericMedian(residuals);
         const deviations = residuals.map(function (r) { return Math.abs(r - center); });
         const mad = numericMedian(deviations);
         if (!(mad > 0) || !isFinite(mad)) break;
         const sigma = 1.4826 * mad;
         const limit = 3.5 * sigma;
         const filtered = [];
         for (let k = 0; k < active.length; ++k) {
            const i = active[k];
            const residual = ys[i] - (fit.scale * xs[i] + fit.offset);
            if (Math.abs(residual - center) <= limit) filtered.push(i);
         }
         if (filtered.length < 128 || filtered.length > 0.995 * active.length) break;
         active = filtered;
         const next = leastSquaresAffine(xs, ys, active);
         if (!next) break;
         fit = next;
      }

      // After exposure normalization same-filter panels should differ only
      // moderately in throughput. Extreme slopes are more likely to be a bad
      // overlap fit than a real photometric relationship, so fall back to a
      // robust additive match in that case.
      if (!(fit.scale > 0.5 && fit.scale < 2.0)) {
         const differences = [];
         for (let k = 0; k < active.length; ++k) {
            const i = active[k];
            differences.push(ys[i] - xs[i]);
         }
         const offsetOnly = numericMedian(differences);
         if (!isFinite(offsetOnly)) return null;
         fit.scale = 1;
         fit.offset = offsetOnly;
         fit.method = "OFFSET_ONLY";
      } else {
         fit.method = "ROBUST_AFFINE";
      }
      fit.usedSamples = active.length;
      return fit;
   }

   function intersectBounds(a, b, width, height) {
      if (!a || !b) return null;
      const x0 = Math.max(0, Math.ceil(Math.max(a.x0, b.x0)));
      const y0 = Math.max(0, Math.ceil(Math.max(a.y0, b.y0)));
      const x1 = Math.min(width, Math.floor(Math.min(a.x1, b.x1)));
      const y1 = Math.min(height, Math.floor(Math.min(a.y1, b.y1)));
      if (x1 - x0 < 64 || y1 - y0 < 64) return null;
      return { x0: x0, y0: y0, x1: x1, y1: y1,
         width: x1 - x0, height: y1 - y0, area: (x1 - x0) * (y1 - y0) };
   }

   function sampleOverlapPair(pathA, pathB, overlap, scaleA, scaleB) {
      let aWindows = [], bWindows = [];
      const xs = [], ys = [];
      try {
         aWindows = ImageWindow.open(resolveInputPath(pathA));
         bWindows = ImageWindow.open(resolveInputPath(pathB));
         if (!aWindows || aWindows.length !== 1 || !bWindows || bWindows.length !== 1)
            throw new Error("Cannot open projected panels for overlap matching.");
         const imageA = aWindows[0].mainView.image;
         const imageB = bWindows[0].mainView.image;
         const block = 48;
         const gridX = Math.max(3, Math.min(6, Math.floor(overlap.width / 512)));
         const gridY = Math.max(3, Math.min(6, Math.floor(overlap.height / 512)));
         const sampleStride = 2;
         const eps = 1.0e-12;
         for (let gy = 0; gy < gridY; ++gy) {
            const cy = overlap.y0 + Math.floor((gy + 0.5) * overlap.height / gridY);
            let by0 = Math.max(overlap.y0, cy - Math.floor(block / 2));
            by0 = Math.min(by0, overlap.y1 - block);
            for (let gx = 0; gx < gridX; ++gx) {
               const cx = overlap.x0 + Math.floor((gx + 0.5) * overlap.width / gridX);
               let bx0 = Math.max(overlap.x0, cx - Math.floor(block / 2));
               bx0 = Math.min(bx0, overlap.x1 - block);
               const rect = new Rect(bx0, by0, bx0 + block, by0 + block);
               const a = [], b = [];
               imageA.getSamples(a, rect, 0);
               imageB.getSamples(b, rect, 0);
               const length = Math.min(a.length, b.length);
               for (let sample = 0; sample < length; sample += sampleStride) {
                  const va = Number(a[sample]), vb = Number(b[sample]);
                  if (!isFinite(va) || !isFinite(vb) || Math.abs(va) <= eps || Math.abs(vb) <= eps)
                     continue;
                  // Fit normalized A = scale * normalized B + offset.
                  ys.push(va * scaleA);
                  xs.push(vb * scaleB);
               }
            }
         }
      } finally {
         for (let i = 0; i < aWindows.length; ++i) if (!aWindows[i].isNull) aWindows[i].forceClose();
         for (let i = 0; i < bWindows.length; ++i) if (!bWindows[i].isNull) bWindows[i].forceClose();
      }
      return { xs: xs, ys: ys };
   }

   function disjointSet(size) {
      const parent = [], rank = [];
      for (let i = 0; i < size; ++i) { parent[i] = i; rank[i] = 0; }
      function find(x) {
         while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
         return x;
      }
      function unite(a, b) {
         a = find(a); b = find(b);
         if (a === b) return false;
         if (rank[a] < rank[b]) { const t = a; a = b; b = t; }
         parent[b] = a;
         if (rank[a] === rank[b]) ++rank[a];
         return true;
      }
      return { find: find, unite: unite };
   }

   // Independent aperture photometry. No external star-detector include is needed.
   // Coordinates are already on the same mosaic grid; local peaks are matched
   // geometrically before any flux ratios or background differences are fitted.
   function robustSigma(values) {
      const center = numericMedian(values);
      return 1.4826 * numericMedian(values.map(function(v) { return Math.abs(v-center); }));
   }

   function readImageSamples(image, rect, channel) {
      const expected=Math.round((rect.x1-rect.x0)*(rect.y1-rect.y0));
      if(sampleReadAPI!=="array"){
         const buffer=new Float64Array(expected);
         try {
            const returned=image.getSamples(buffer,rect,channel);
            const samples=returned&&typeof returned.length==="number"?returned:buffer;
            if(samples.length!==expected)throw new Error("Image sample count mismatch: expected "+expected+", received "+samples.length);
            sampleReadAPI="typed";return samples;
         }catch(e){if(!typedSampleAPIUnsupported(e)||/sample count mismatch/i.test(String(e)))throw e;sampleReadAPI="array";}
      }
      const buffer=[],returned=image.getSamples(buffer,rect,channel);
      const samples=returned&&typeof returned.length==="number"?returned:buffer;
      if(samples.length!==expected)throw new Error("Image sample count mismatch: expected "+expected+", received "+samples.length);
      return samples;
   }

   function blockStars(data, width, height) {
      const values=[];
      for(let i=0;i<data.length;i+=7) if(isFinite(data[i]) && data[i]!==0) values.push(Number(data[i]));
      const background=numericMedian(values), noise=robustSigma(values);
      if(!isFinite(background) || !(noise>0)) return [];
      const peaks=[], margin=20, threshold=background+6*noise;
      for(let y=margin;y<height-margin;++y) for(let x=margin;x<width-margin;++x) {
         const index=y*width+x, value=Number(data[index]);
         if(!(value>threshold) || value>=0.98) continue;
         let maximum=true, neighbors=0;
         for(let dy=-1;dy<=1;++dy) for(let dx=-1;dx<=1;++dx) {
            if(dx===0 && dy===0)continue;
            const v=Number(data[index+dy*width+dx]);
            if(v>=value)maximum=false;
            if(v>background+3*noise)++neighbors;
         }
         if(!maximum || neighbors<3)continue; // Exclude isolated hot pixels.
         peaks.push({x:x,y:y,peak:value});
      }
      peaks.sort(function(a,b){return b.peak-a.peak;});
      // One aperture candidate per bright core. Raw local maxima can include
      // several noise/PSF peaks within the same nine-pixel aperture; treating
      // these as separate neighbors vetoed almost every useful bright star.
      // Close blends remain subject to the aperture-shape and isolation checks.
      const selected=[];
      for(let i=0;i<peaks.length;++i) {
         const peak=peaks[i];
         if(selected.some(function(other){const dx=peak.x-other.x,dy=peak.y-other.y;return dx*dx+dy*dy<=100;}))continue;
         selected.push(peak);
         if(selected.length>=160)break;
      }
      return selected;
   }

   function apertureFlux(data, width, height, star, radius) {
      const outer=18, inner=13, annulus=[], aperture=[];
      let signal=0, peak=-Infinity;
      for(let dy=-outer;dy<=outer;++dy) for(let dx=-outer;dx<=outer;++dx) {
         const r2=dx*dx+dy*dy;
         if(r2>outer*outer)continue;
         const x=star.x+dx,y=star.y+dy;
         if(x<0 || y<0 || x>=width || y>=height)return null;
         const value=Number(data[y*width+x]);
         if(!isFinite(value) || value===0)return null;
         if(r2<=radius*radius){aperture.push(value);signal+=value;peak=Math.max(peak,value);}
         else if(r2>=inner*inner)annulus.push(value);
      }
      const background=numericMedian(annulus), noise=robustSigma(annulus);
      const flux=signal-aperture.length*background;
      const error=Math.max(1e-14,noise*Math.sqrt(aperture.length*(1+aperture.length/annulus.length)));
      if(!(flux>15*error) || peak>=0.98 || !isFinite(flux))return null;
      return {flux:flux,error:error};
   }

   function matchedBlockPhotometry(a,b,width,height,gx,gy,starsOnly) {
      const sa=blockStars(a,width,height),sb=blockStars(b,width,height),pairs=[];
      const diagnostics={detectedA:sa.length,detectedB:sb.length,isolatedA:0,
         matched:0,nearMatches:0,nearOffsetXSum:0,nearOffsetYSum:0,apertureRejected:0,shapeRejected:0,accepted:0,validPixels:0};
      function isolated(star,list) {
         for(let i=0;i<list.length;++i) if(list[i]!==star) {
            const dx=list[i].x-star.x,dy=list[i].y-star.y;
            if(dx*dx+dy*dy<36*36)return false;
         }
         return true;
      }
      for(let i=0;i<sa.length;++i) {
         const star=sa[i];
         if(!isolated(star,sa))continue;
         ++diagnostics.isolatedA;
         let nearest=null,nearestDistance=145;
         for(let k=0;k<sb.length;++k){const dx=sb[k].x-star.x,dy=sb[k].y-star.y,d=dx*dx+dy*dy;
            if(d<nearestDistance){nearestDistance=d;nearest=sb[k];}}
         if(nearest && nearestDistance<=144){++diagnostics.nearMatches;
            diagnostics.nearOffsetXSum+=nearest.x-star.x;diagnostics.nearOffsetYSum+=nearest.y-star.y;}
         const matches=sb.filter(function(other){const dx=other.x-star.x,dy=other.y-star.y;return dx*dx+dy*dy<=4;});
         if(matches.length!==1 || !isolated(matches[0],sb))continue;
         ++diagnostics.matched;
         const fa=apertureFlux(a,width,height,star,9),fb=apertureFlux(b,width,height,matches[0],9);
         const smallA=apertureFlux(a,width,height,star,6),smallB=apertureFlux(b,width,height,matches[0],6);
         if(!fa || !fb || !smallA || !smallB){++diagnostics.apertureRejected;continue;}
         const ratio=fa.flux/fb.flux,smallRatio=smallA.flux/smallB.flux;
         if(Math.abs(Math.log(ratio/smallRatio))>0.06){++diagnostics.shapeRejected;continue;}
         ++diagnostics.accepted;
         pairs.push({ratio:ratio,relativeError:Math.sqrt(Math.pow(fa.error/fa.flux,2)+Math.pow(fb.error/fb.flux,2)),
            cell:gx+','+gy,x:star.x,y:star.y});
      }
      if(starsOnly)return {stars:pairs,diagnostics:diagnostics};
      // Exclude star neighborhoods in both images. Paired differences, not
      // independently sampled sky regions, retain the same nebulosity.
      const medA=[],medB=[];
      const stars=sa.concat(sb);
      for(let y=4;y<height-4;y+=3)for(let x=4;x<width-4;x+=3) {
         let clear=true;
         for(let k=0;k<stars.length;++k) {const dx=x-stars[k].x,dy=y-stars[k].y;if(dx*dx+dy*dy<20*20){clear=false;break;}}
         if(!clear)continue;
         const va=Number(a[y*width+x]),vb=Number(b[y*width+x]);
         if(!isFinite(va)||!isFinite(vb)||va===0||vb===0)continue;
         medA.push(va);medB.push(vb);
      }
      for(let i=0;i<a.length;++i)if(isFinite(a[i])&&isFinite(b[i])&&a[i]!==0&&b[i]!==0)++diagnostics.validPixels;
      return {stars:pairs,a:medA,b:medB,diagnostics:diagnostics};
   }

   function growthApertureFlux(data,width,height,star,catalog) {
      // A crowded field does not require two non-overlapping sky annuli.
      // Reject another detected core inside the measurement aperture; mask
      // neighboring cores out of the robust sky estimate instead.
      const outer=24,inner=19,annulus=[],sums=[0,0],counts=[0,0];let peak=-Infinity;
      if(star.x<outer||star.y<outer||star.x+outer>=width||star.y+outer>=height)return null;
      const neighbors=catalog.filter(function(other){return other!==star&&Math.abs(other.x-star.x)<=30&&Math.abs(other.y-star.y)<=30;});
      if(neighbors.some(function(other){const dx=other.x-star.x,dy=other.y-star.y;return dx*dx+dy*dy<15*15;}))return null;
      for(let dy=-outer;dy<=outer;++dy)for(let dx=-outer;dx<=outer;++dx){
         const r2=dx*dx+dy*dy;if(r2>outer*outer)continue;
         const value=Number(data[(star.y+dy)*width+star.x+dx]);
         if(!isFinite(value)||value===0)return null;
         if(r2<=15*15){sums[1]+=value;++counts[1];peak=Math.max(peak,value);if(r2<=12*12){sums[0]+=value;++counts[0];}}
         else if(r2>=inner*inner){
            const x=star.x+dx,y=star.y+dy;
            if(!neighbors.some(function(other){const nx=x-other.x,ny=y-other.y;return nx*nx+ny*ny<=6*6;}))annulus.push(value);
         }
      }
      if(annulus.length<100||peak>=0.98)return null;
      const background=numericMedian(annulus),noise=robustSigma(annulus),flux=[],error=[];
      for(let index=0;index<2;++index){
         flux[index]=sums[index]-counts[index]*background;
         error[index]=Math.max(1e-14,noise*Math.sqrt(counts[index]*(1+counts[index]/annulus.length)));
         if(!isFinite(flux[index])||!(flux[index]>15*error[index]))return null;
      }
      // Each image must independently approach a stable total flux. This
      // prevents agreeing ratios from concealing two truncated/blended PSFs.
      if(Math.abs(Math.log(flux[1]/flux[0]))>0.06)return null;
      return {flux:flux[1],smallFlux:flux[0],error:error[1],skyPixels:annulus.length};
   }

   function matchedGrowthPhotometry(a,b,width,height,gx,gy) {
      const sa=blockStars(a,width,height),sb=blockStars(b,width,height),pairs=[];
      const diagnostics={detectedA:sa.length,detectedB:sb.length,matched:0,apertureRejected:0,shapeRejected:0,accepted:0};
      for(let index=0;index<sa.length;++index){
         const star=sa[index],matches=sb.filter(function(other){const dx=other.x-star.x,dy=other.y-star.y;return dx*dx+dy*dy<=4;});
         if(matches.length!==1)continue;
         const other=matches[0],reverse=sa.filter(function(candidate){const dx=candidate.x-other.x,dy=candidate.y-other.y;return dx*dx+dy*dy<=4;});
         if(reverse.length!==1)continue;
         ++diagnostics.matched;
         const fa=growthApertureFlux(a,width,height,star,sa),fb=growthApertureFlux(b,width,height,other,sb);
         if(!fa||!fb){++diagnostics.apertureRejected;continue;}
         const ratio=fa.flux/fb.flux,smallRatio=fa.smallFlux/fb.smallFlux;
         if(Math.abs(Math.log(ratio/smallRatio))>0.06){++diagnostics.shapeRejected;continue;}
         ++diagnostics.accepted;
         pairs.push({ratio:ratio,relativeError:Math.sqrt(Math.pow(fa.error/fa.flux,2)+Math.pow(fb.error/fb.flux,2)),cell:gx+","+gy,x:star.x,y:star.y});
      }
      return {stars:pairs,diagnostics:diagnostics};
   }

   function fitGrowthScale(stars,label) {
      const fit=fitStellarScale(stars,label);
      if(fit)fit.method="MATCHED_GROWTH_12_15_MASKED_SKY19_24_1";
      return fit;
   }

   function fitStellarScale(stars,label) {
      function reject(reason){if(label)console.noteln("Overlap scale rejected ("+label+"): "+reason);return null;}
      if(stars.length<12)return reject(stars.length+" initial stars; need 12");
      let active=stars.slice();
      for(let pass=0;pass<4;++pass) {
         const logs=active.map(function(s){return Math.log(s.ratio);});
         const center=numericMedian(logs),sigma=robustSigma(logs);
         active=active.filter(function(s){return Math.abs(Math.log(s.ratio)-center)<=Math.max(0.015,3.5*sigma,3*s.relativeError);});
         if(active.length<12)return reject(active.length+" of "+stars.length+" stars survived clipping; need 12");
      }
      const logs=active.map(function(s){return Math.log(s.ratio);});
      const cells={};active.forEach(function(s){cells[s.cell]=true;});
      if(Object.keys(cells).length<3)return reject(active.length+" surviving stars in "+Object.keys(cells).length+" cells; need 3 cells");
      const scatter=robustSigma(logs),scale=Math.exp(numericMedian(logs));
      if(!(scale>0)||!isFinite(scale)||scatter>0.12)return reject("scale="+scale+", log scatter="+scatter+" (limit 0.12), surviving stars="+active.length);
      return {scale:scale,stars:active.length,cells:Object.keys(cells).length,scatter:scatter,
         uncertainty:Math.max(0.003,scatter/Math.sqrt(active.length)),method:'MATCHED_APERTURE_PHOTOMETRY'};
   }

   function fitHighPrecisionGrowth(stars){
      const eligible=stars.filter(s=>s.relativeError<=0.035&&s.ratio>0&&isFinite(s.ratio));
      const a=[],b=[];eligible.forEach(s=>{const cell=s.cell.split(",").map(Number);((cell[0]+cell[1])%2?a:b).push(s);});
      const train=fitGrowthScale(a,"high precision training"),test=fitGrowthScale(b,"high precision held-out");
      if(!train||!test||Math.abs(Math.log(train.scale/test.scale))>0.05)return null;
      const fit=fitGrowthScale(eligible,"high precision combined");
      if(!fit)return null;
      fit.method="HIGH_PRECISION_GROWTH_SPATIAL_HOLDOUT_1";fit.heldOut={training:train,validation:test};
      return fit;
   }
   function psfAdaptiveFlux(data,w,h,star,catalog) {
      const outer=28, inner=23;
      if(star.x<outer||star.y<outer||star.x+outer>=w||star.y+outer>=h)return null;
      const neighbors=catalog.filter(o=>o!==star&&Math.abs(o.x-star.x)<=36&&Math.abs(o.y-star.y)<=36);
      const sky=[[],[],[],[]];
      for(let y=-outer;y<=outer;y++)for(let x=-outer;x<=outer;x++){
         const r=x*x+y*y;if(r<inner*inner||r>outer*outer)continue;
         const v=Number(data[(star.y+y)*w+star.x+x]);if(!isFinite(v)||v===0)return null;
         if(neighbors.some(o=>(o.x-star.x-x)**2+(o.y-star.y-y)**2<49))continue;
         sky[(x>=0?1:0)+(y>=0?2:0)].push(v);
      }
      if(sky.some(q=>q.length<35))return null;
      const med=sky.map(numericMedian),bg=med.reduce((a,b)=>a+b,0)/4;
      const slopeX=(med[1]+med[3]-med[0]-med[2])/(4*16),slopeY=(med[2]+med[3]-med[0]-med[1])/(4*16);
      const noise=numericMedian(sky.map(robustSigma));if(!(noise>0))return null;
      const signal=(x,y)=>Number(data[(star.y+y)*w+star.x+x])-bg-slopeX*x-slopeY*y;
      let sum=0,sx=0,sy=0,sxx=0,syy=0;
      for(let y=-7;y<=7;y++)for(let x=-7;x<=7;x++){
         if(x*x+y*y>49)continue;const v=signal(x,y);if(!isFinite(v))return null;
         if(v<3*noise)continue;sum+=v;sx+=v*x;sy+=v*y;sxx+=v*x*x;syy+=v*y*y;
      }
      if(!(sum>0)||star.peak>=.98)return null;
      const cx=sx/sum,cy=sy/sum, vx=sxx/sum-cx*cx,vy=syy/sum-cy*cy;
      if(!(vx>0&&vy>0)||Math.hypot(cx,cy)>2.5||Math.max(vx,vy)/Math.min(vx,vy)>3)return null;
      const sigma=Math.sqrt(Math.max(vx,vy)),radius=Math.max(7,Math.min(16,Math.ceil(4*sigma))),small=radius-2;
      if(neighbors.some(o=>Math.hypot(o.x-star.x-cx,o.y-star.y-cy)<radius+4))return null;
      let flux=0,smallFlux=0,n=0;
      for(let y=-19;y<=19;y++)for(let x=-19;x<=19;x++){
         const r=(x-cx)**2+(y-cy)**2;if(r>radius*radius)continue;
         const raw=Number(data[(star.y+y)*w+star.x+x]);if(!isFinite(raw)||raw===0||raw>=.98)return null;
         const v=signal(x,y);flux+=v;n++;if(r<=small*small)smallFlux+=v;
      }
      const error=Math.max(1e-14,noise*Math.sqrt(n*(1+n/sky.reduce((a,q)=>a+q.length,0))));
      if(!(flux>20*error&&smallFlux>0)||Math.abs(Math.log(flux/smallFlux))>.06)return null;
      return {flux:flux,smallFlux:smallFlux,error:error,cx:star.x+cx,cy:star.y+cy,sigma:sigma};
   }
   function psfOverlapStars(a,b,w,h) {
      const sa=blockStars(a,w,h),sb=blockStars(b,w,h),pairs=[],offsets=[];
      for(const star of sa){
         const matches=sb.filter(o=>(o.x-star.x)**2+(o.y-star.y)**2<=9);
         if(matches.length!==1)continue;const other=matches[0];
         if(sa.filter(o=>(o.x-other.x)**2+(o.y-other.y)**2<=9).length!==1)continue;
         const fa=psfAdaptiveFlux(a,w,h,star,sa),fb=psfAdaptiveFlux(b,w,h,other,sb);if(!fa||!fb)continue;
         const dx=fb.cx-fa.cx,dy=fb.cy-fa.cy;offsets.push({dx:dx,dy:dy});
         if(Math.hypot(dx,dy)>1.5)continue;
         const ratio=fa.flux/fb.flux;if(Math.abs(Math.log(ratio/(fa.smallFlux/fb.smallFlux)))>.06)continue;
         pairs.push({ratio:ratio,relativeError:Math.hypot(fa.error/fa.flux,fb.error/fb.flux),x:star.x,y:star.y});
      }
      return {stars:pairs,offsets:offsets};
   }
   function psfOverlapFallback(imageA,imageB,overlap,progress){
      const tiles=denseOverlapTiles(overlap),stars=[],offsets=[];
      for(let k=0;k<tiles.length;k++){
         const t=tiles[k],r=new Rect(t.x0,t.y0,t.x1,t.y1),w=t.x1-t.x0,h=t.y1-t.y0;
         if(progress)progress("PSF-aware overlap: tile "+(k+1)+" / "+tiles.length);
         const result=psfOverlapStars(readImageSamples(imageA,r,0),readImageSamples(imageB,r,0),w,h);
         result.stars.forEach(star=>{star.cell=Math.min(2,Math.floor((t.x0+star.x-overlap.x0)*3/overlap.width))+","+Math.min(2,Math.floor((t.y0+star.y-overlap.y0)*3/overlap.height));stars.push(star);});
         Array.prototype.push.apply(offsets,result.offsets);processEvents();if(betaCancelRequested)throw Error("User canceled PSF-aware photometry");
      }
      console.noteln("PSF-aware residuals: "+JSON.stringify({pairs:offsets.length,medianDx:numericMedian(offsets.map(o=>o.dx)),medianDy:numericMedian(offsets.map(o=>o.dy)),medianDistance:numericMedian(offsets.map(o=>Math.hypot(o.dx,o.dy))),usable:stars.length}));
      const fit=fitHighPrecisionGrowth(stars);if(fit)fit.method="PSF_ADAPTIVE_TILTED_SKY_SPATIAL_HOLDOUT_1";return fit;
   }
   let photometryDiagnosticExports=0;

   function saveDiagnosticCrop(image,rect,output,label) {
      const width=rect.x1-rect.x0,height=rect.y1-rect.y0;
      let crop=null;
      try {
         const pixels=readImageSamples(image,rect,0);
         crop=new ImageWindow(width,height,1,32,true,false,uniqueViewId("AH_DIAGNOSTIC_"+label));
         crop.mainView.beginProcess(UndoFlag_NoSwapFile);
         try {crop.mainView.image.setSamples(pixels,new Rect(0,0,width,height),0);}
         finally {crop.mainView.endProcess();}
         if(!crop.saveAs(output,false,false,true,false))throw new Error("Cannot save diagnostic crop: "+output);
      } finally {if(crop && !crop.isNull)crop.forceClose();}
   }

   function exportRawReferenceAudit(panel,label,canvas,selected,directory) {
      const source=panel.originalReferencePath || "";
      const result={side:label,source:source,resolvedSource:resolveInputPath(source),solvedMaster:panel.solvedPath,status:"NOT_AVAILABLE",samples:[]};
      // A registration reference has the master's pixel geometry. Arbitrary
      // original exposures must never be assigned that geometry without their
      // registration transform. Require the exact recorded source reference.
      if(!source || !panel.lightPaths || !panel.lightPaths.some(function(path){return samePath(path,source);}) ||
         !fileExists(source) || !fileExists(panel.solvedPath)) {
         result.reason=!source?"No original registration reference is recorded":
            !panel.lightPaths || !panel.lightPaths.some(function(path){return samePath(path,source);})?"Recorded reference is not a member of this panel's source list":
            !fileExists(source)?"Original reference file is missing: "+resolveInputPath(source):"Solved master is missing: "+panel.solvedPath;
         console.warningln("<end><cbr>Source audit "+label+" NOT_AVAILABLE: "+result.reason+"; saved source: "+source);
         return result;
      }
      let solved=[],raw=[],projected=null;
      try {
         const sidecar=panel.solvedPath+".json";
         if(!fileExists(sidecar) || readJson(sidecar).astrometryRecipe!=="CATALOG_SOLVE_WCS_CENTER_HINT_3")
            throw new Error("Source audit requires the cached catalog-verified master solution.");
         solved=ImageWindow.open(resolveInputPath(panel.solvedPath));
         if(!solved || solved.length!==1)throw new Error("Cannot open solved master for source audit.");
         const metadata=requireAstrometry(solved[0]);
         const width=solved[0].mainView.image.width,height=solved[0].mainView.image.height;
         solved[0].forceClose();solved=[];
         raw=ImageWindow.open(resolveInputPath(source));
         if(!raw || raw.length!==1)throw new Error("Cannot open original source for audit.");
         const image=raw[0].mainView.image;
         if(image.width!==width || image.height!==height || image.numberOfChannels!==1)
            throw new Error("Original registration reference does not match the monochrome master's pixel dimensions.");
         // Metadata changes affect only this temporary window. No calibration,
         // scaling, stretching or file write is applied to the original exposure.
         metadata.SaveKeywords(raw[0],false);metadata.SaveProperties(raw[0]);
         raw[0].regenerateAstrometricSolution();requireAstrometry(raw[0]);
         const warp=new ImageReprojection(canvas.interpolation,canvas.clamping,"_raw_audit");
         projected=betaNative(warp,"ImageReprojection",function(){return warp.reprojectedImage(canvas.metadata,raw[0],new Point(-0.5));});
         if(!projected || projected.isNull)throw new Error("Source-audit reprojection produced no image.");
         if(projected.mainView.image.width!==canvas.specification.width || projected.mainView.image.height!==canvas.specification.height)
            throw new Error("Source-audit reprojection has unexpected canvas dimensions.");
         for(let i=0;i<selected.length;++i) {
            const cell=selected[i],r=cell.rect,output=directory+"/RAW_"+label+"_cell"+String(i+1)+".fits";
            saveDiagnosticCrop(projected.mainView.image,new Rect(r.x0,r.y0,r.x1,r.y1),output,"RAW_"+label);
            result.samples.push({path:output,rect:r,gridX:cell.gx,gridY:cell.gy});
         }
         result.status="EXPORTED";
         console.noteln("<end><cbr>Source audit "+label+" EXPORTED: "+inputLocationDescription(source)+"; "+result.samples.length+" crops");
         result.note="Original, uncalibrated reference pixels reprojected using the verified master geometry. Compare with the matching A/B master crops; resampling is the only pixel operation.";
      } catch(error) {
         result.status="FAILED";result.reason=String(error);
         console.warningln("<end><cbr>Source audit "+label+" could not be completed: "+error);
      } finally {
         if(projected && !projected.isNull)projected.forceClose();
         solved.concat(raw).forEach(function(window){if(!window.isNull)window.forceClose();});
      }
      return result;
   }

   function exportFailedPhotometrySamples(pathA,pathB,imageA,imageB,cells,totals,block,auditContext,origin) {
      // One failed pair per mosaic run: bounded output, linear pixels, no WCS
      // assigned to a crop. Source images and registration caches are untouched.
      // imageA/imageB may be overlap-local crops; origin shifts cutout rects
      // between the local frame and the shared-canvas rects kept in samples.json.
      const offset=origin||{x0:0,y0:0};
      if(photometryDiagnosticExports>=1)return;
      ++photometryDiagnosticExports;
      const root=logDirectory(betaRun.projectDirectory,"internal/photometry");
      const projectionKey=stableHashText(JSON.stringify([
         fileExists(pathA+".json")?readJson(pathA+".json"):pathA,
         fileExists(pathB+".json")?readJson(pathB+".json"):pathB]));
      const directory=root+"/"+safeKey(fileBaseName(pathA)+"__"+fileBaseName(pathB))+"_"+projectionKey;
      ensureDirectory(directory);
      const reportPath=directory+"/samples.json";
      if(fileExists(reportPath)) {
         const saved=readJson(reportPath);
         if(saved.recipe==="LINEAR_SHARED_CANVAS_CROPS_SOURCE_AUDIT_RELINK_3" && saved.pathA===pathA && saved.pathB===pathB && saved.samples &&
            saved.samples.length===6 && saved.samples.every(function(item){return fileExists(item.path);}) &&
            (!auditContext || saved.rawAudit && saved.rawAudit.length===2 && saved.rawAudit.every(function(item){
               return samePath(item.resolvedSource,resolveInputPath(item.source)) && item.status==="EXPORTED" && item.samples.length===3 && item.samples.every(function(sample){return fileExists(sample.path);});}))) {
            console.warningln("<end><cbr>Upload these existing linear diagnostic cutouts and samples.json: "+directory);
            return;
         }
      }
      const ranked=cells.slice().sort(function(a,b){
         return b.diagnostics.validPixels-a.diagnostics.validPixels ||
            Math.min(b.diagnostics.detectedA,b.diagnostics.detectedB)-Math.min(a.diagnostics.detectedA,a.diagnostics.detectedB);
      });
      const selected=[];
      for(let index=0;index<ranked.length && selected.length<3;++index){
         if(selected.some(function(cell){return Math.abs(cell.gx-ranked[index].gx)+Math.abs(cell.gy-ranked[index].gy)<2;}))continue;
         selected.push(ranked[index]);
      }
      const samples=[];
      for(let index=0;index<selected.length;++index) {
         const cell=selected[index],rect=new Rect(cell.rect.x0-offset.x0,cell.rect.y0-offset.y0,cell.rect.x1-offset.x0,cell.rect.y1-offset.y0);
         for(let side=0;side<2;++side) {
            const label=side===0?"A":"B",output=directory+"/"+label+"_cell"+String(index+1)+".fits";
            saveDiagnosticCrop(side===0?imageA:imageB,rect,output,label);
            samples.push({path:output,side:label,source:side===0?pathA:pathB,rect:cell.rect,
               gridX:cell.gx,gridY:cell.gy,diagnostics:cell.diagnostics});
         }
      }
      const rawAudit=[];
      if(auditContext) {
         console.noteln("<end><cbr>Exporting original-reference audit crops for the first failed pair; completed integrations remain cached.");
         rawAudit.push(exportRawReferenceAudit(auditContext.panelA,"A",auditContext.canvas,selected,directory));
         rawAudit.push(exportRawReferenceAudit(auditContext.panelB,"B",auditContext.canvas,selected,directory));
      }
      saveJson(reportPath,{recipe:"LINEAR_SHARED_CANVAS_CROPS_SOURCE_AUDIT_RELINK_3",pathA:pathA,pathB:pathB,
         blockSize:block,diagnostics:totals,samples:samples,rawAudit:rawAudit,
         note:"Paired float32 FITS cutouts at identical shared-canvas coordinates. Linear and unscaled; no crop astrometry. Upload paired A/B files and this JSON for diagnosis."});
      console.warningln("<end><cbr>Upload these linear diagnostic cutouts and samples.json: "+directory);
      checkpointRunLog();
   }

   function photometryBundleRecord(manifest,project,state,records) {
      const failure=state&&state.photometryFailure;
      if(!failure||!failure.isolatedJobs||!failure.isolatedJobs.length||!state.canvas)
         throw new Error("No saved disconnected photometry failure is available. Keep the latest failure log and project outputs.");
      const expected={},repairs=state.astrometryRepairs||[];
      const root=localProjectionDirectory(projectOutputPath(project,"mosaic"),{specification:state.canvas});
      (manifest.integrationPlan||[]).forEach(function(job){
         if(job.filter!==failure.filter||!groupIsIncluded(manifest,job))return;
         const revision=jobRevisionToken(job,manifest.processing.localNormalizationEnabled);
         const path=root+"/"+safeKey(job.jobId)+"_"+safeKey(revision)+((state.gridCheckedJobs||[]).indexOf(job.jobId)>=0?"_grid51":repairs.indexOf(job.jobId)>=0?"_astrepair4":"")+"_canvas.xisf";
         expected[canonicalPath(path).toLowerCase()]=job.jobId;
      });
      const matches=records.filter(function(entry){
         const a=expected[canonicalPath(entry.report.pathA||"").toLowerCase()],b=expected[canonicalPath(entry.report.pathB||"").toLowerCase()];
         return a&&b&&(failure.isolatedJobs.indexOf(a)>=0||failure.isolatedJobs.indexOf(b)>=0)&&
            entry.report.recipe==="LINEAR_SHARED_CANVAS_CROPS_SOURCE_AUDIT_RELINK_3"&&Array.isArray(entry.report.samples)&&entry.report.samples.length===6;
      });
      matches.sort(function(a,b){return a.path<b.path?-1:a.path>b.path?1:0;});
      if(!matches.length)throw new Error("No diagnostic cutouts match the current failed panel revisions and repaired geometry. Export stopped without running any processing. Send logs/AstroHog-latest.log instead.");
      return matches[0];
   }

   function photometryBundlePixels(project,path,metadata) {
      const owned=assertProjectOutputPath(project,path);
      if(!fileExists(owned))throw new Error("Diagnostic cutout is missing: "+owned+". No pipeline processing was run.");
      const header=betaHeader(owned);
      if(!(header.width>0&&header.height>0&&header.width<=512&&header.height<=512&&header.channels===1))
         throw new Error("Expected a single-channel diagnostic cutout no larger than 512 pixels: "+owned);
      let windows=[];
      try {
         windows=ImageWindow.open(owned);
         if(!windows||windows.length!==1)throw new Error("Cannot decode diagnostic cutout: "+owned);
         const image=windows[0].mainView.image;
         if(image.width!==header.width||image.height!==header.height||image.numberOfChannels!==1)
            throw new Error("Diagnostic cutout dimensions changed: "+owned);
         const values=readImageSamples(image,new Rect(0,0,image.width,image.height),0),pixels=[];
         let nonfinite=0;
         for(let index=0;index<values.length;++index){const value=Number(values[index]);pixels.push(isFinite(value)?value:null);if(!isFinite(value))++nonfinite;}
         return {path:owned,metadata:metadata,width:image.width,height:image.height,channels:1,
            ordering:"row-major, x varies fastest",encoding:"linear unscaled numbers; nonfinite samples encoded as null",
            nonfiniteSamples:nonfinite,pixels:pixels};
      } finally {for(let index=0;windows&&index<windows.length;++index)windows[index].forceClose();}
   }

   function exportPhotometryBundle(manifest,project) {
      const statePath=projectOutputPath(project,"mosaic/mosaic-state.json");
      if(!fileExists(statePath))throw new Error("No saved mosaic state exists in this project.");
      const state=readJson(statePath),records=[];
      ["logs/internal/photometry","mosaic/photometry-diagnostics"].forEach(function(rel){
         const root=projectOutputPath(project,rel);
         if(!File.directoryExists(root))return;
         const find=new FileFind;let started=false;
         try {
            started=find.begin(root+"/*");
            if(started)do{
               if(!find.isDirectory||find.name==="."||find.name==="..")continue;
               const path=projectOutputPath(project,rel+"/"+find.name+"/samples.json");
               if(fileExists(path))try{records.push({path:path,report:readJson(path)});}catch(error){console.warningln("Skipping unreadable diagnostic index: "+path);}
            }while(find.next());
         }finally{if(started)find.end();}
      });
      const selected=photometryBundleRecord(manifest,project,state,records),report=selected.report;
      const bundle={schemaVersion:1,recipe:"EXISTING_LINEAR_PHOTOMETRY_BUNDLE_1",scriptVersion:SCRIPT_VERSION,
         exportedUtc:(new Date()).toISOString(),failure:state.photometryFailure,canvas:state.canvas,
         diagnosticIndex:selected.path,diagnostics:report,images:[],warnings:[],latestLog:null,
         note:"Existing paired linear master and original-reference audit cutouts. No calibration, stacking, solving, reprojection or rescaling was performed during export. Pixel coordinates are in the original shared canvas; cutouts have no independent WCS."};
      const items=report.samples.map(function(sample){return {path:sample.path,metadata:{kind:"INTEGRATED_MASTER",sample:sample}};});
      (report.rawAudit||[]).forEach(function(audit){
         if(audit.status!=="EXPORTED"){bundle.warnings.push("Original-reference audit unavailable: "+String(audit.reason||audit.status));return;}
         if(!Array.isArray(audit.samples)||audit.samples.length>3)throw new Error("Invalid original-reference diagnostic index.");
         audit.samples.forEach(function(sample){items.push({path:sample.path,metadata:{kind:"ORIGINAL_REFERENCE",sample:sample,audit:audit}});});
      });
      if(items.length>12)throw new Error("Too many diagnostic cutouts; export stopped.");
      for(let index=0;index<items.length;++index){bundle.images.push(photometryBundlePixels(project,items[index].path,items[index].metadata));processEvents();}
      const logPath=projectOutputPath(project,"logs/AstroHog-latest.log");
      if(fileExists(logPath))bundle.latestLog=File.readTextFile(logPath);
      else bundle.warnings.push("The latest support log was not present.");
      logDirectory(project);
      const output=projectOutputPath(project,"logs/AstroHog-photometry-samples.json");
      ensureDirectory(parentDirectory(output));
      // Write atomically; the original support log and all science caches stay untouched.
      betaSafeLogWrite(output,JSON.stringify(bundle));
      return output;
   }

   function denseOverlapTiles(overlap) {
      const nx=Math.ceil(overlap.width/512),ny=Math.ceil(overlap.height/512),total=nx*ny,limit=Math.min(96,total),tiles=[];
      for(let k=0;k<limit;++k){
         const index=Math.floor((k+0.5)*total/limit),gx=index%nx,gy=Math.floor(index/nx);
         const left=overlap.x0+Math.floor(gx*overlap.width/nx),right=overlap.x0+Math.floor((gx+1)*overlap.width/nx);
         const top=overlap.y0+Math.floor(gy*overlap.height/ny),bottom=overlap.y0+Math.floor((gy+1)*overlap.height/ny);
         if(right-left>=64 && bottom-top>=64)tiles.push({x0:left,y0:top,x1:right,y1:bottom});
      }
      return tiles;
   }

   function denseOverlapStars(imageA,imageB,overlap,grid,progress) {
      const tiles=denseOverlapTiles(overlap),stars=[],growthStars=[],growthTotals={detectedA:0,detectedB:0,matched:0,apertureRejected:0,shapeRejected:0,accepted:0};
      for(let k=0;k<tiles.length;++k){
         const t=tiles[k],rect=new Rect(t.x0,t.y0,t.x1,t.y1),width=t.x1-t.x0,height=t.y1-t.y0;
         if(progress)progress("Dense overlap star search: tile "+(k+1)+" / "+tiles.length);
         const a=readImageSamples(imageA,rect,0),b=readImageSamples(imageB,rect,0);
         const measured=matchedBlockPhotometry(a,b,width,height,0,0,true);
         measured.stars.forEach(function(star){
            const x=t.x0+star.x,y=t.y0+star.y;
            star.cell=Math.min(grid-1,Math.floor((x-overlap.x0)*grid/overlap.width))+","+
               Math.min(grid-1,Math.floor((y-overlap.y0)*grid/overlap.height));
            stars.push(star);
         });
         const growth=matchedGrowthPhotometry(a,b,width,height,0,0);
         Object.keys(growthTotals).forEach(function(key){growthTotals[key]+=growth.diagnostics[key];});
         growth.stars.forEach(function(star){
            const x=t.x0+star.x,y=t.y0+star.y;
            star.cell=Math.min(grid-1,Math.floor((x-overlap.x0)*grid/overlap.width))+","+
               Math.min(grid-1,Math.floor((y-overlap.y0)*grid/overlap.height));
            growthStars.push(star);
         });
         processEvents();
      }
      console.noteln("<end><cbr>Dense overlap star search: "+tiles.length+" disjoint tiles, "+stars.length+" usable stars; previous layouts not pooled.");
      console.noteln("<end><cbr>Growth-aperture overlap search: "+JSON.stringify(growthTotals)+"; independent 12/15-pixel convergence and masked sky required.");
      return {stars:stars,growthStars:growthStars,growthDiagnostics:growthTotals,tiles:tiles.length};
   }

   function overlapBackgroundSamples(cells,fit) {
      return cells.map(function(cell){
         const differences=cell.a.map(function(v,i){return v-fit.scale*cell.b[i];});
         return {gx:cell.gx,gy:cell.gy,x:cell.x,y:cell.y,a:numericMedian(cell.a),b:numericMedian(cell.b),
            difference:numericMedian(differences),noise:robustSigma(differences),count:differences.length};
      });
   }

   function samplePhotometricOverlap(pathA,pathB,overlap,progress,auditContext) {
      // A small pairwise intersection is an unusable edge, not a fatal
      // mosaic error. Other panel pairs may connect both panels reliably.
      if(Math.floor(Math.min(overlap.width,overlap.height)/5)<64){
         const pair=auditContext&&auditContext.panelA&&auditContext.panelB ?
            auditContext.panelA.jobId+" / "+auditContext.panelB.jobId : displayFileName(pathA)+" / "+displayFileName(pathB);
         console.warningln("<end><cbr>Skipping narrow photometry overlap: "+pair+" ("+overlap.width+" x "+overlap.height+" px; five sample cells need at least 64 px each).");
         return null;
      }
      const recipe={recipe:"APERTURE9_PRIMARY_GROWTH15_MASKED_SKY_FALLBACK_V5",pathA:pathA,pathB:pathB,overlap:overlap,
         projectionA:fileExists(pathA+".json")?readJson(pathA+".json"):null,
         projectionB:fileExists(pathB+".json")?readJson(pathB+".json"):null};
      const oldRecipe=Object.assign({},recipe);
      const oldPath=pathA+".photometry_"+stableHashText(JSON.stringify(oldRecipe))+".json";
      recipe.recipe="APERTURE9_PRIMARY_GROWTH15_PSF_ADAPTIVE_V6";
      const cachePath=pathA+".photometry_"+stableHashText(JSON.stringify(recipe))+".json";
      if(fileExists(oldPath)){
         const old=readJson(oldPath);if(sameMosaicCache(old.recipe,oldRecipe)&&old.result&&old.result.fit&&Array.isArray(old.result.samples))return old.result;
      }
      const legacyRecipe=Object.assign({},recipe,{recipe:"APERTURE9_MERGE10_ANNULUS13_18_GRID5_ADAPTIVE512_SOURCE_AUDIT_V3"});
      const legacyPath=pathA+".photometry_"+stableHashText(JSON.stringify(legacyRecipe))+".json";
      const priorRecipe=Object.assign({},recipe,{recipe:"APERTURE9_PRIMARY_GROWTH15_MASKED_SKY_FALLBACK_V4"});
      const priorPath=pathA+".photometry_"+stableHashText(JSON.stringify(priorRecipe))+".json";
      if(fileExists(priorPath)){
         const saved=readJson(priorPath);if(sameMosaicCache(saved.recipe,priorRecipe)&&saved.result&&saved.result.fit&&Array.isArray(saved.result.samples))return saved.result;
      }
      if(fileExists(legacyPath)){
         const saved=readJson(legacyPath);
         if(sameMosaicCache(saved.recipe,legacyRecipe)&&saved.result&&saved.result.fit&&Array.isArray(saved.result.samples)){
            if(progress)progress("Reusing accepted primary photometry from previous build");
            return saved.result;
         }
      }
      if(fileExists(cachePath)){
         const cached=readJson(cachePath);
         if(sameMosaicCache(cached.recipe,recipe)&&cached.rejected===true){
            if(progress)progress("Retrying rejected photometry edge with fresh stellar measurements");
         }
         if(sameMosaicCache(cached.recipe,recipe) && cached.result && cached.result.fit && Array.isArray(cached.result.samples)){
            if(progress)progress("Reusing measured photometry/background samples");
            return cached.result;
         }
      }
      let aw=[],bw=[];
      let grid=5;
      let lastRejected=null,lastDenseGrowth=null;
      // Only small sample blocks inside the overlap are measured, so open that
      // region instead of two full-canvas windows per edge.
      const crop={x0:Math.floor(overlap.x0),y0:Math.floor(overlap.y0),x1:Math.ceil(overlap.x1),y1:Math.ceil(overlap.y1)};
      const localOverlap={x0:overlap.x0-crop.x0,y0:overlap.y0-crop.y0,x1:overlap.x1-crop.x0,y1:overlap.y1-crop.y0,width:overlap.width,height:overlap.height};
      try {
         aw=[openCroppedProjection(pathA,crop,"photometryA")];bw=[openCroppedProjection(pathB,crop,"photometryB")];
         let previousLayout="";
         for(let pass=0;pass<3;++pass){
            grid=pass===2?3:5;
            const block=Math.min(pass===0?256:512,Math.floor(Math.min(localOverlap.width,localOverlap.height)/grid));
            if(block<64)return null;
            const layout=grid+"x"+grid+":"+block;
            if(layout===previousLayout)continue;
            previousLayout=layout;
            const stars=[],growthStars=[],cells=[],growthTotals={detectedA:0,detectedB:0,matched:0,apertureRejected:0,shapeRejected:0,accepted:0},totals={detectedA:0,detectedB:0,isolatedA:0,matched:0,nearMatches:0,nearOffsetXSum:0,nearOffsetYSum:0,
               apertureRejected:0,shapeRejected:0,accepted:0,validPixels:0};
            if(pass && progress)progress('Retrying photometry: '+grid+' x '+grid+' disjoint '+block+'-pixel sample areas');
            for(let gy=0;gy<grid;++gy)for(let gx=0;gx<grid;++gx) {
               const cx=localOverlap.x0+(gx+0.5)*localOverlap.width/grid,cy=localOverlap.y0+(gy+0.5)*localOverlap.height/grid;
               const x0=Math.max(localOverlap.x0,Math.min(localOverlap.x1-block,Math.floor(cx-block/2)));
               const y0=Math.max(localOverlap.y0,Math.min(localOverlap.y1-block,Math.floor(cy-block/2)));
               const rect=new Rect(x0,y0,x0+block,y0+block);
               const a=readImageSamples(aw[0].mainView.image,rect,0),b=readImageSamples(bw[0].mainView.image,rect,0);
               const measured=matchedBlockPhotometry(a,b,block,block,gx,gy);
               const growth=matchedGrowthPhotometry(a,b,block,block,gx,gy);
               Array.prototype.push.apply(growthStars,growth.stars);
               Object.keys(growthTotals).forEach(function(key){growthTotals[key]+=growth.diagnostics[key];});
               Array.prototype.push.apply(stars,measured.stars);
               Object.keys(totals).forEach(function(key){totals[key]+=measured.diagnostics[key];});
               cells.push({gx:gx,gy:gy,x:crop.x0+x0+block/2,y:crop.y0+y0+block/2,a:measured.a,b:measured.b,
                  rect:{x0:crop.x0+x0,y0:crop.y0+y0,x1:crop.x0+x0+block,y1:crop.y0+y0+block},diagnostics:measured.diagnostics});
               if(progress && gx===0)progress('Photometry/background sample row '+(gy+1)+' / '+grid);
               processEvents();
            }
            const primaryFit=fitStellarScale(stars),fit=primaryFit||fitGrowthScale(growthStars);
            const validCells={};(primaryFit?stars:growthStars).forEach(function(star){validCells[star.cell]=true;});
            console.noteln('<end><cbr>Photometry diagnostics ('+grid+'x'+grid+', '+block+' px): '+JSON.stringify(totals)+
               ', populatedCells='+Object.keys(validCells).length+', fit='+(fit?'accepted':'rejected'));
            console.noteln('<end><cbr>Growth-aperture diagnostics: '+JSON.stringify(growthTotals)+', selected='+(primaryFit?'primary':fit?fit.method:'no accepted fit'));
            checkpointRunLog();
            if(!fit){lastRejected={cells:cells,totals:totals,growthTotals:growthTotals,block:block,grid:grid};continue;}
            const samples=overlapBackgroundSamples(cells,fit);
            const result={fit:fit,samples:samples,overlap:overlap,grid:grid,diagnostics:totals,growthDiagnostics:growthTotals,blockSize:block};
            saveJson(cachePath,{recipe:recipe,result:result});
            return result;
         }
         if(lastRejected) {
            const dense=denseOverlapStars(aw[0].mainView.image,bw[0].mainView.image,localOverlap,lastRejected.grid,progress);
            lastDenseGrowth=dense.growthDiagnostics;
            const fit=fitStellarScale(dense.stars,"dense primary")||fitGrowthScale(dense.growthStars,"dense growth")||fitHighPrecisionGrowth(dense.growthStars)||psfOverlapFallback(aw[0].mainView.image,bw[0].mainView.image,localOverlap,progress);
            console.noteln("<end><cbr>Dense overlap fit: "+(fit?JSON.stringify(fit):"rejected; existing quality requirements unchanged"));
            if(fit){
               const result={fit:fit,samples:overlapBackgroundSamples(lastRejected.cells,fit),overlap:overlap,
                  grid:lastRejected.grid,diagnostics:lastRejected.totals,growthDiagnostics:dense.growthDiagnostics,blockSize:lastRejected.block,
                  stellarSampling:"DISJOINT_TILES_MAX96_PRIMARY_OR_GROWTH_2",stellarTiles:dense.tiles};
               saveJson(cachePath,{recipe:recipe,result:result});return result;
            }
            try {exportFailedPhotometrySamples(pathA,pathB,aw[0].mainView.image,bw[0].mainView.image,
               lastRejected.cells,lastRejected.totals,lastRejected.block,auditContext,crop);}
            catch(diagnosticError){console.warningln("<end><cbr>Could not export linear diagnostic cutouts: "+diagnosticError);}
         }
         saveJson(cachePath,{recipe:recipe,rejected:true,reason:"No valid spatially distributed stellar fit",diagnostics:lastRejected?lastRejected.totals:null,growthDiagnostics:lastRejected?lastRejected.growthTotals:null,denseGrowthDiagnostics:lastDenseGrowth});
         return null;
      } finally {aw.concat(bw).forEach(function(w){if(!w.isNull)w.forceClose();});}
   }

   // Solve all measured scale relations, anchored at one panel. Redundant
   // overlaps are checked instead of accepting an unchecked scale chain.
   // Find log scales inside every measured interval. Positive and negative
   // directions form a difference-constraints graph; a negative cycle means
   // no joint solution exists at this tolerance. Never delete measurements.
   function boundedScaleLogs(n,edges,root){
      function feasible(fraction){
         const d=new Array(n).fill(0);
         for(let pass=0;pass<n;pass++){
            let changed=false;
            for(let k=0;k<edges.length;k++){
               const e=edges[k],v=Math.log(e.scale),t=fraction*Math.max(.04,5*e.uncertainty);
               if(!isFinite(v)||!isFinite(t))return null;
               if(d[e.j]>d[e.i]+v+t+1e-12){d[e.j]=d[e.i]+v+t;changed=true;}
               if(d[e.i]>d[e.j]-v+t+1e-12){d[e.i]=d[e.j]-v+t;changed=true;}
            }
            if(!changed)return d.map(x=>x-d[root]);
         }
         return null;
      }
      let best=feasible(1);if(!best)return null;
      let lo=0,hi=1;
      for(let b=0;b<25;b++){const mid=(lo+hi)/2,candidate=feasible(mid);if(candidate){hi=mid;best=candidate;}else lo=mid;}
      return best;
   }
   function solvePhotometricGraph(count,edges,root) {
      const logs=[],adjacency=[];
      for(let i=0;i<count;++i){logs.push(0);adjacency.push([]);}
      const dsu=disjointSet(count);
      edges.forEach(function(e){
         dsu.unite(e.i,e.j);
         const weight=1/Math.pow(Math.max(0.003,e.uncertainty),2),v=Math.log(e.scale);
         adjacency[e.i].push({to:e.j,delta:-v,weight:weight});
         adjacency[e.j].push({to:e.i,delta:v,weight:weight});
      });
      for(let i=0;i<count;++i)if(dsu.find(i)!==dsu.find(root))throw new Error('Photometric overlap graph is disconnected: panel '+(i+1)+'. Check alignment, stars and coverage; integrations were kept.');
      // Anchored weighted least squares. Direct elimination avoids a slow or
      // unconverged iterative solution on long chains of overlapping panels.
      const size=count-1,matrix=[],rhs=[];
      function variable(i){return i<root?i:i-1;}
      for(let i=0;i<size;++i){matrix.push(new Array(size).fill(0));rhs.push(0);}
      edges.forEach(function(e){
         const w=1/Math.pow(Math.max(0.003,e.uncertainty),2),delta=Math.log(e.scale);
         if(e.i!==root){const i=variable(e.i);matrix[i][i]+=w;rhs[i]-=w*delta;}
         if(e.j!==root){const j=variable(e.j);matrix[j][j]+=w;rhs[j]+=w*delta;}
         if(e.i!==root && e.j!==root){const i=variable(e.i),j=variable(e.j);matrix[i][j]-=w;matrix[j][i]-=w;}
      });
      for(let column=0;column<size;++column){
         let pivot=column;
         for(let row=column+1;row<size;++row)if(Math.abs(matrix[row][column])>Math.abs(matrix[pivot][column]))pivot=row;
         if(!(Math.abs(matrix[pivot][column])>1e-12))throw new Error('Photometric graph is numerically singular.');
         if(pivot!==column){const row=matrix[column];matrix[column]=matrix[pivot];matrix[pivot]=row;const value=rhs[column];rhs[column]=rhs[pivot];rhs[pivot]=value;}
         for(let row=column+1;row<size;++row){
            const factor=matrix[row][column]/matrix[column][column];
            for(let k=column;k<size;++k)matrix[row][k]-=factor*matrix[column][k];
            rhs[row]-=factor*rhs[column];
         }
      }
      const solution=new Array(size).fill(0);
      for(let row=size-1;row>=0;--row){let value=rhs[row];for(let k=row+1;k<size;++k)value-=matrix[row][k]*solution[k];solution[row]=value/matrix[row][row];}
      for(let i=0;i<count;++i)if(i!==root)logs[i]=solution[variable(i)];
      if(edges.some(e=>Math.abs(logs[e.j]-logs[e.i]-Math.log(e.scale))>Math.max(.04,5*e.uncertainty))){
         const bounded=boundedScaleLogs(count,edges,root);
         if(bounded){for(let k=0;k<count;k++)logs[k]=bounded[k];console.noteln("Stellar scale consistency: using bounded fit; checking all "+edges.length+" overlaps against original tolerances.");}
      }
      edges.forEach(function(e){
         e.closureResidual=logs[e.j]-logs[e.i]-Math.log(e.scale);
         if(Math.abs(e.closureResidual)>Math.max(0.04,5*e.uncertainty))
            throw new Error('Inconsistent stellar scales between panels '+(e.i+1)+' and '+(e.j+1)+'. Review photometry and alignment.');
      });
      return logs.map(function(v){return Math.exp(v);});
   }

   // Fit same-sky differences jointly. The reference panel remains unchanged;
   // stellar scales are fixed and are never re-fitted from nebulosity/background.
   function backgroundBasis(x,y,geometry,degree) {
      const u=(x-geometry.cx)/geometry.sx,v=(y-geometry.cy)/geometry.sy;
      return degree===0?[1]:degree===2?[1,u,v,u*u,u*v,v*v]:[1,u,v];
   }

   function solveSymmetricBackground(matrix,rhs) {
      const n=rhs.length,L=matrix.map(function(row){return row.slice();}),b=rhs.slice();
      for(let i=0;i<n;++i){
         for(let j=0;j<=i;++j){
            let s=L[i][j];for(let k=0;k<j;++k)s-=L[i][k]*L[j][k];
            if(i===j){if(!(s>0)||!isFinite(s))throw new Error('Joint background fit is numerically singular.');L[i][j]=Math.sqrt(s);}
            else L[i][j]=s/L[j][j];
         }
      }
      for(let i=0;i<n;++i){for(let k=0;k<i;++k)b[i]-=L[i][k]*b[k];b[i]/=L[i][i];}
      for(let i=n-1;i>=0;--i){for(let k=i+1;k<n;++k)b[i]-=L[k][i]*b[k];b[i]/=L[i][i];}
      return b;
   }

   function fitJointBackground(rows,count,root,geometry,degree,penalty,strength) {
      const terms=degree===0?1:degree===2?6:3,size=(count-1)*terms;
      if(rows.length<size)throw new Error('Insufficient samples for joint background fit.');
      function block(i){return (i<root?i:i-1)*terms;}
      const equations=rows.map(function(row){
         const basis=backgroundBasis(row.x,row.y,geometry,degree),indices=[],values=[];
         if(row.i!==root)for(let k=0;k<terms;++k){indices.push(block(row.i)+k);values.push(-basis[k]);}
         if(row.j!==root)for(let k=0;k<terms;++k){indices.push(block(row.j)+k);values.push(basis[k]);}
         return {indices:indices,values:values,value:row.value,edge:row.edge};
      });
      let solution=new Array(size).fill(0),weights=new Array(rows.length).fill(1);
      for(let iteration=0;iteration<5;++iteration){
         const matrix=[],rhs=new Array(size).fill(0);
         for(let i=0;i<size;++i)matrix.push(new Array(size).fill(0));
         equations.forEach(function(e,index){
            const w=weights[index];
            for(let a=0;a<e.indices.length;++a){const i=e.indices[a],v=e.values[a];rhs[i]+=w*v*e.value;
               for(let b=0;b<e.indices.length;++b)matrix[i][e.indices[b]]+=w*v*e.values[b];}
         });
         // Weak slope damping stabilizes narrow overlaps; stronger curvature
         // damping favors a plane when the data do not constrain curvature.
         for(let i=0;i<size;++i){const k=i%terms;matrix[i][i]+=(k===0?1e-10:k<3?1e-7:0.005)*Math.max(1,rows.length/100);}
         if(strength>0)for(let p=0;p<count;p++)if(p!==root){
            const off=block(p);
            for(let j=1;j<terms;j++)for(let k=1;k<terms;k++)matrix[off+j][off+k]+=strength*penalty[p][j][k];
         }
         processEvents();
         if(betaCancelRequested)throw Error("Canceled during panel fitting.");
         solution=solveSymmetricBackground(matrix,rhs);
         const residuals=equations.map(function(e){return e.values.reduce(function(s,v,k){return s+v*solution[e.indices[k]];},0)-e.value;});
         // Reject individual bad cells relative to their own overlap. Using
         // one global residual center would downweight an entire disagreeing
         // join and recreate the old unchecked-tree failure.
         const byEdge={};equations.forEach(function(e,k){if(!byEdge[e.edge])byEdge[e.edge]=[];byEdge[e.edge].push(residuals[k]);});
         const stats={};Object.keys(byEdge).forEach(function(key){stats[key]={center:numericMedian(byEdge[key]),sigma:Math.max(1e-8,robustSigma(byEdge[key]))};});
         weights=residuals.map(function(r,k){const stat=stats[equations[k].edge];return Math.max(0.05,Math.min(1,2.5*stat.sigma/Math.max(1e-12,Math.abs(r-stat.center))));});
      }
      const surfaces=[];
      for(let i=0;i<count;++i)surfaces.push({method:'JOINT_OVERLAP_POLYNOMIAL_1',degree:degree,geometry:geometry,
         coefficients:i===root?new Array(terms).fill(0):solution.slice(block(i),block(i)+terms),referenceIndex:root});
      return surfaces;
   }

   function backgroundValidation(rows,surfaces) {
      const absolute=rows.map(function(r){return Math.abs(r.value+backgroundSurfaceAt(surfaces[r.i],r.x,r.y)-backgroundSurfaceAt(surfaces[r.j],r.x,r.y));}).sort(function(a,b){return a-b;});
      if(!absolute.length)return null;
      const median=numericMedian(absolute),p90=absolute[Math.min(absolute.length-1,Math.floor(0.9*absolute.length))];
      return {samples:absolute.length,medianAbsolute:median,p90Absolute:p90,score:median+0.5*p90};
   }

   function solveJointBackground(count,edges,root,scales,canvas) {
      const geometry={cx:canvas.specification.width/2,cy:canvas.specification.height/2,
         sx:Math.max(1,canvas.specification.width/2),sy:Math.max(1,canvas.specification.height/2)};
      const rows=[];
      edges.forEach(function(edge,edgeIndex){
         let valid=0;
         edge.samples.forEach(function(s,index){
            if(!(s.count>=100) || !isFinite(s.x)||!isFinite(s.y)||!isFinite(s.difference)||!isFinite(s.b))return;
            const value=scales[edge.i]*s.difference+(scales[edge.i]*edge.scale-scales[edge.j])*s.b;
            if(!isFinite(value))return;
            const heldOut=isFinite(s.gx)&&isFinite(s.gy)?(s.gx+2*s.gy)%5===0:index%5===0;
            rows.push({i:edge.i,j:edge.j,x:s.x,y:s.y,value:value,edge:edgeIndex,heldOut:heldOut});++valid;
         });
         const required=edge.backgroundRule==="CONTIGUOUS_STRIP"?2*edge.grid:Math.max(6,Math.ceil(Math.pow(edge.grid||0,2)*0.6));
         if(valid<required)throw new Error('Too few valid same-sky background samples for panels '+(edge.i+1)+' / '+(edge.j+1)+'. Integrations were kept.');
      });
      let degree=1,validation={method:'SPATIALLY_HELD_OUT_OVERLAP_SAMPLES_1',plane:null,quadratic:null,selectedDegree:1};
      const training=rows.filter(function(r){return !r.heldOut;}),testing=rows.filter(function(r){return r.heldOut;});
      if(testing.length>=5 && training.length>=(count-1)*6+6 && count<=64){
         const plane=fitJointBackground(training,count,root,geometry,1),quadratic=fitJointBackground(training,count,root,geometry,2);
         validation.plane=backgroundValidation(testing,plane);validation.quadratic=backgroundValidation(testing,quadratic);
         if(validation.quadratic.score<0.9*validation.plane.score && validation.quadratic.p90Absolute<=validation.plane.p90Absolute){degree=2;validation.selectedDegree=2;}
      }
      const surfaces=fitJointBackground(rows,count,root,geometry,degree);
      validation.trainingSamples=rows.length;validation.final=backgroundValidation(rows,surfaces);
      console.noteln('<end><cbr>Joint background fit: all '+edges.length+' overlap edges, '+rows.length+' samples, degree '+degree+', reference panel '+(root+1)+'. Validation: '+JSON.stringify(validation));
      return {surfaces:surfaces,validation:validation};
   }

   function smoothBackgroundBasis(x,y,surface) {
      const b=surface.bounds;
      const u=Math.max(b.x0,Math.min(b.x1,x))/surface.width,v=Math.max(b.y0,Math.min(b.y1,y))/surface.height;
      const terms=[1,u,v];
      surface.nodes.forEach(function(node){const d=(u-node[0])*(u-node[0])+(v-node[1])*(v-node[1]);terms.push(0.5*d*Math.log(Math.max(1e-20,d)));});
      return terms;
   }

   function fitSmoothBackground(rows,count,root,width,height,grid,damping,bounds,fields,strength) {
      const nodes=[];for(let y=0;y<grid;++y)for(let x=0;x<grid;++x)nodes.push([x/(grid-1),y/(grid-1)]);
      const terms=3+nodes.length,size=(count-1)*terms;
      if(size>256||rows.length<size+6)throw new Error("Insufficient bounded resources or samples for smooth background fit.");
      const surfaces=[];
      for(let i=0;i<count;++i)surfaces.push({method:"JOINT_REGULARIZED_RADIAL_BACKGROUND_1",width:width,height:height,bounds:bounds[i],nodes:nodes,coefficients:new Array(terms).fill(0),referenceIndex:root,grid:grid,damping:damping});
      const penalty=fields.map(function(field,i){
         const b=field.points.map(p=>smoothBackgroundBasis(p.x,p.y,surfaces[i]));
         return basisCovariance(b);
      });
      const equations=rows.map(function(row){
         const indices=[],values=[];
         [row.i,row.j].forEach(function(panel,side){if(panel===root)return;const offset=(panel<root?panel:panel-1)*terms,basis=smoothBackgroundBasis(row.x,row.y,surfaces[panel]);
            basis.forEach(function(value,k){indices.push(offset+k);values.push((side===0?-1:1)*value);});});
         return {indices:indices,values:values,value:row.value};
      });
      let solution=new Array(size).fill(0),weights=new Array(rows.length).fill(1);
      for(let pass=0;pass<6;++pass){
         const matrix=[],rhs=new Array(size).fill(0);for(let i=0;i<size;++i)matrix.push(new Array(size).fill(0));
         equations.forEach(function(e,index){const w=weights[index];for(let a=0;a<e.indices.length;++a){const i=e.indices[a],v=e.values[a];rhs[i]+=w*v*e.value;for(let b=0;b<e.indices.length;++b)matrix[i][e.indices[b]]+=w*v*e.values[b];}});
         for(let i=0;i<size;++i){const k=i%terms;matrix[i][i]+=k===0?1e-10:k<3?1e-8:damping;}
         for(let p=0;p<count;p++)if(p!==root){
            const off=(p<root?p:p-1)*terms;
            for(let j=1;j<terms;j++)for(let k=1;k<terms;k++)matrix[off+j][off+k]+=strength*penalty[p][j][k];
         }
         if(betaCancelRequested)throw Error("Canceled during radial background fitting.");
         solution=solveSymmetricBackground(matrix,rhs);
         const residuals=equations.map(function(e){return e.values.reduce(function(sum,v,k){return sum+v*solution[e.indices[k]];},0)-e.value;});
         const sigma=Math.max(1e-8,robustSigma(residuals));weights=residuals.map(function(value){return Math.max(0.05,Math.min(1,2.5*sigma/Math.max(1e-12,Math.abs(value))));});
         processEvents();
      }
      for(let i=0;i<count;++i)if(i!==root){const offset=(i<root?i:i-1)*terms;surfaces[i].coefficients=solution.slice(offset,offset+terms);}
      return surfaces;
   }

   function blendBackgroundSurfaces(polynomial,radial,fraction) {
      if(!(fraction>0&&fraction<=1)||polynomial.length!==radial.length)throw new Error("Invalid background update strength or panel count.");
      if(fraction===1)return radial;
      return radial.map(function(surface,i){return {method:"DAMPED_BACKGROUND_1",fraction:fraction,polynomial:polynomial[i],radial:surface};});
   }

   function backgroundCandidateChecks(testing,baseTraining,surfaces,edgeCount) {
      const checks=[];
      for(let index=0;index<edgeCount;++index){const local=testing.filter(function(r){return r.edge===index;});if(local.length<3)continue;
         const before=backgroundValidation(local,baseTraining),after=backgroundValidation(local,surfaces);
         checks.push({edge:index,before:before,after:after,acceptable:after.p90Absolute<=Math.max(5e-6,1.25*before.p90Absolute)});}
      return checks;
   }

   // The offsets are free. Penalize only the spatial variance of a panel's
   // correction. No science sample or absolute sky level is a fitting target.
   function fieldPenalty(fields,geometry,degree) {
      return fields.map(function(field){
         const b=field.points.map(p=>backgroundBasis(p.x,p.y,geometry,degree));
         return basisCovariance(b);
      });
   }
   function basisCovariance(b){
      const means=b[0].map((v,k)=>b.reduce((s,a)=>s+a[k],0)/b.length);
      return means.map((u,j)=>means.map((v,k)=>b.reduce((s,a)=>s+(a[j]-u)*(a[k]-v),0)/Math.max(1,b.length-1)));
   }
   function fieldSpan(values) {
      const a=values.slice().sort((x,y)=>x-y);
      return a[Math.round(.95*(a.length-1))]-a[Math.round(.05*(a.length-1))];
   }
   function samplePanelInteriors(paths,group,canvas,progress) {
      const spec=canvas.specification;
      return paths.map(function(path,i){
         reportMosaicStep(progress,group[i].filter+"/MATCH","Sampling panel interior: "+group[i].jobId,i+1,paths.length);
         processEvents();
         if(betaCancelRequested)throw Error("Canceled during background sampling.");
         const rect=projectionLocalRect(path,spec.width,spec.height);
         const b=canvas.boundsByPath[canonicalPath(group[i].solvedPath).toLowerCase()]||rect;
         const points=[];
         resourceGuardAllocation("Panel background samples",rect.width*rect.height*4+64*1024*1024,true);
         const windows=ImageWindow.open(path);
         try {
            if(!windows||windows.length!==1)throw Error("Cannot sample "+path);
            const im=windows[0].mainView.image;
            if(im.width!==rect.width||im.height!==rect.height)throw Error("Panel geometry changed: "+path);
            for(let j=0;j<11;j++)for(let k=0;k<11;k++){
               const x=Math.floor(b.x0+(.05+.09*k)*(b.x1-b.x0)),y=Math.floor(b.y0+(.05+.09*j)*(b.y1-b.y0));
               const u=x-rect.x0,v=y-rect.y0;
               if(u<24||v<24||u+25>im.width||v+25>im.height)continue;
               const data=readImageSamples(im,new Rect(u-24,v-24,u+25,v+25),0),values=[];
               for(let t=0;t<data.length;t+=3)if(Number.isFinite(data[t])&&data[t]>0&&data[t]<1)values.push(data[t]);
               if(values.length>=.95*Math.ceil(data.length/3))points.push({x:x,y:y,raw:numericMedian(values)});
            }
         }finally{(windows||[]).forEach(w=>{if(w&&!w.isNull)w.forceClose();});}
         if(points.length<12){
            console.warningln("Limited valid sky samples for "+group[i].jobId+"; using geometry and conservative background limits.");
            points.length=0;
            for(let y=0;y<5;y++)for(let x=0;x<5;x++)points.push({x:b.x0+(b.x1-b.x0)*x/4,y:b.y0+(b.y1-b.y0)*y/4,raw:null});
         }
         return {job:group[i].jobId,points:points,bounds:b};
      });
   }
   function fieldChecks(fields,scales,surfaces,floor) {
      return fields.map(function(field,i){
         const points=field.points,measured=Number.isFinite(points[0].raw);
         const delta=points.map(p=>backgroundSurfaceAt(surfaces[i],p.x,p.y));
         const raw=points.map(p=>p.raw*scales[i]),span=fieldSpan(delta);
         const source=measured?fieldSpan(raw):0;
         const after=measured?fieldSpan(raw.map((v,j)=>v+delta[j])):null;
         // Test the unsampled margins too. Do not clamp a surface at a join.
         const b=field.bounds,outer=delta.slice();
         for(let k=0;k<=8;k++){
            const x=b.x0+(b.x1-b.x0)*k/8,y=b.y0+(b.y1-b.y0)*k/8;
            outer.push(backgroundSurfaceAt(surfaces[i],x,b.y0),backgroundSurfaceAt(surfaces[i],x,b.y1),
               backgroundSurfaceAt(surfaces[i],b.x0,y),backgroundSurfaceAt(surfaces[i],b.x1,y));
         }
         const extent=Math.max.apply(null,outer)-Math.min.apply(null,outer);
         const limit=Math.max(source,floor);
         return {jobId:field.job,samples:measured?points.length:0,rawSpan:measured?source/scales[i]:null,scaledSpan:measured?source:null,
            shiftSpan:span,predictedSpan:after,outerSpan:extent,ratio:span/limit,
            safe:span<=2.5*limit&&extent<=5*limit&&(!measured||after<=3*limit)};
      });
   }

   function solveValidatedBackground(count,edges,root,scales,canvas,fields,progress) {
      const baseline=solveJointBackground(count,edges,root,scales,canvas),rows=[];
      const width=canvas.specification.width,height=canvas.specification.height;
      const bounds=new Array(count).fill(null).map(function(){return {x0:width,y0:height,x1:0,y1:0};});
      edges.forEach(function(edge,edgeIndex){edge.samples.forEach(function(s,index){
         if(!(s.count>=100)||!isFinite(s.x)||!isFinite(s.y)||!isFinite(s.difference)||!isFinite(s.b))return;
         const value=scales[edge.i]*s.difference+(scales[edge.i]*edge.scale-scales[edge.j])*s.b;if(!isFinite(value))return;
         rows.push({i:edge.i,j:edge.j,x:s.x,y:s.y,value:value,edge:edgeIndex,heldOut:isFinite(s.gx)&&isFinite(s.gy)?(s.gx+2*s.gy)%5===0:index%5===0});
         [edge.i,edge.j].forEach(function(i){const b=bounds[i];b.x0=Math.min(b.x0,s.x);b.x1=Math.max(b.x1,s.x);b.y0=Math.min(b.y0,s.y);b.y1=Math.max(b.y1,s.y);});
      });});
      const training=rows.filter(function(r){return !r.heldOut;}),testing=rows.filter(function(r){return r.heldOut;});
      const geometry=baseline.surfaces[0].geometry;
      const connectivity=disjointSet(count);
      training.forEach(r=>connectivity.unite(r.i,r.j));
      const validSplit=testing.length>=5&&training.length>=(count-1)*3&&count<=64&&
         fields.every((f,i)=>connectivity.find(i)===connectivity.find(root));
      const fitRows=validSplit?training:rows,checkRows=validSplit?testing:rows;
      const degree=baseline.validation.selectedDegree;
      const base=validSplit?fitJointBackground(fitRows,count,root,geometry,degree):baseline.surfaces;
      const reference=backgroundValidation(checkRows,base);
      const floor=Math.max(0.000005,1.5*reference.p90Absolute);
      const validation={method:"OVERLAP_AND_INTERIOR_68",baseline:baseline.validation,baselineHeldOut:validSplit?reference:null,
         heldOut:validSplit,fieldFloor:floor,candidates:[],baselineFields:fieldChecks(fields,scales,baseline.surfaces,floor)};
      const choices=[];
      function candidate(label,fit,complexity){
         processEvents();
         if(betaCancelRequested)throw Error("Canceled during background evaluation.");
         if(progress)progress("Comparing background models: "+label);
         let h;
         try{h=fit(fitRows);}
         catch(e){
            if(betaCancelRequested||!/numerically singular|Insufficient samples for joint background/.test(String(e)))throw e;
            validation.candidates.push({model:label,rejected:String(e)});return;
         }
         const stats=backgroundValidation(checkRows,h);
         const checks=fieldChecks(fields,scales,h,floor);
         const worst=Math.max.apply(null,checks.map(v=>v.ratio));
         const typical=numericMedian(checks.map(v=>v.ratio));
         const edgeStats=backgroundCandidateChecks(checkRows,base,h,edges.length);
         const badEdges=edgeStats.filter(e=>e.after.p90Absolute>Math.max(0.000005,1.8*e.before.p90Absolute,1.8*reference.p90Absolute));
         const safe=checks.every(v=>v.safe);
         const seamOK=stats.p90Absolute<=Math.max(.000005,1.75*reference.p90Absolute)&&
            stats.medianAbsolute<=Math.max(.000005,1.5*reference.medianAbsolute)&&!badEdges.length;
         const cost=stats.score+Math.max(.000005,reference.score)*(.10*typical+.065*worst+complexity);
         const detail={model:label,stats:stats,fieldSafe:safe,maxRelativeShift:worst,medianRelativeShift:typical,
            seamOK:seamOK,worseEdges:badEdges.map(e=>e.edge),score:cost};
         validation.candidates.push(detail);
         if(safe&&Number.isFinite(cost))choices.push({record:detail,fit:fit,check:validSplit?edgeStats:null});
      }
      candidate("OFFSET",data=>fitJointBackground(data,count,root,geometry,0),0);
      for(const order of [1,2]){
         if(order===2&&(!validSplit||fitRows.length<(count-1)*6+6))continue;
         const penalty=fieldPenalty(fields,geometry,order);
         const strengths=count>32?[0,2]:[0,.1,.5,1,2,4,12];
         for(const strength of strengths){
            candidate((order===1?"PLANE":"QUADRATIC")+"_"+strength,data=>
               fitJointBackground(data,count,root,geometry,order,penalty,strength),order===1 ? .01 : .035);
         }
      }
      // A bounded radial field can still win when the seam residuals
      // demonstrably improve. Limit the search and keep the same field gates.
      if(validSplit&&testing.length>=12&&count<=16&&training.length>=(count-1)*12+6){
         for(const damping of [.0001,.001,.01])for(const strength of [.1,.5,1,2,4,8]){
            candidate("RADIAL_3_"+damping+"_"+strength,data=>fitSmoothBackground(data,count,root,width,height,3,damping,bounds,fields,strength),.12);
         }
      }
      choices.sort((a,b)=>Number(b.record.seamOK)-Number(a.record.seamOK)||a.record.score-b.record.score);
      let surfaces=null;
      for(const choice of choices){
         let h;
         try{h=choice.fit(rows);}
         catch(e){
            if(betaCancelRequested||!/numerically singular/.test(String(e)))throw e;
            choice.record.fullFitRejected=true;continue;
         }
         const checks=fieldChecks(fields,scales,h,floor);
         if(!checks.every(v=>v.safe)){choice.record.fullFitRejected=true;continue;}
         const full=backgroundValidation(rows,h);
         const seamOK=choice.record.seamOK&&full.p90Absolute<=Math.max(.000005,1.8*reference.p90Absolute);
         if(!seamOK&&surfaces)continue;
         surfaces=h;validation.selected=choice.record.model;validation.fields=checks;
         validation.selectedHeldOut=validSplit?choice.record.stats:null;
         validation.heldOutJoins=(choice.check||[]).map(function(r){
            const e=edges[r.edge];
            return {a:fields[e.i].job,b:fields[e.j].job,rule:e.backgroundRule,before:r.before,after:r.after};
         });
         validation.seamReview=!seamOK;validation.final=full;
         if(seamOK||!choice.record.seamOK)break;
      }
      if(!surfaces)throw Error("No finite, spatially safe background model. Solved panels were kept.");
      if(!validSplit)console.warningln("BACKGROUND REVIEW: limited independent overlap evidence; model checked on fit samples only.");
      if(validation.seamReview)console.warningln("BACKGROUND REVIEW: No model passed both interior and seam limits. Check overlaps before using this mosaic.");
      console.noteln("Background model "+validation.selected+"; seam review="+validation.seamReview+"; checks: "+JSON.stringify(validation.candidates));
      validation.fields.forEach((r,i)=>console.noteln("FIELD "+r.jobId+" raw / scaled / correction / predicted P95-P05: "+
         [r.rawSpan,r.scaledSpan,r.shiftSpan,r.predictedSpan].map(x=>Number.isFinite(x)?x.toExponential(4):"n/a").join(" / ")+
         "; previous model correction="+validation.baselineFields[i].shiftSpan.toExponential(4)));
      return {surfaces:surfaces,validation:validation};
   }

   function boundarySourceKey(path) {
      const value=canonicalPath(path).toLowerCase(),at=value.indexOf("/mosaic/");
      if(at<0)throw new Error("Boundary evidence contains an invalid source path.");
      return value.substring(at);
   }

   function loadBoundaryEvidence(project,group,canvas) {
      if(!group.length||group[0].filter!=="OIII")return null;
      const path=projectOutputPath(project,"logs/AstroHog-seam-diagnostic.json");
      if(!fileExists(path))return null;
      if(!boundaryEvidenceCache||boundaryEvidenceCache.path!==path){
         const bytes=Number(new FileInfo(path).size);if(bytes>100*1024*1024)throw new Error("Seam evidence file exceeds the bounded import size.");
         resourceGuardAllocation("Boundary evidence",Math.max(0,bytes)*6+64*1024*1024);
         const text=File.readTextFile(path),report=JSON.parse(text);
         if(report.schemaVersion!==1||report.tool!=="AstroHog OIII Seam Diagnostic"||String(report.status).indexOf("COMPLETE")!==0||!Array.isArray(report.patches)||report.patches.length>12)
            throw new Error("The saved seam diagnostic is incomplete or unsupported. Re-export it with the standalone seam diagnostic; no restacking is needed.");
         boundaryEvidenceCache={path:path,report:report,fingerprint:stableHashText(text)};
      }
      const evidence=boundaryEvidenceCache,report=evidence.report;
      CANVAS_FIELDS.forEach(function(key){if(!report.canvas||report.canvas[key]!==canvas.specification[key])throw new Error("Seam evidence canvas changed: "+key+". Export fresh seam diagnostics before using this evidence.");});
      if(!Array.isArray(report.panels)||report.panels.length!==group.length)throw new Error("OIII panel membership changed since seam export. Export fresh seam diagnostics.");
      group.forEach(function(panel){const entries=report.panels.filter(function(p){return p.jobId===panel.jobId;});
         if(entries.length!==1||boundarySourceKey(entries[0].path)!==boundarySourceKey(panel.solvedPath))throw new Error("OIII source revision changed since seam export: "+panel.jobId+". Export fresh seam diagnostics.");});
      return evidence;
   }

   function boundaryEvidenceCells(report,edges,group) {
      const additions=[],stats={patches:0,cells:0,heldOutPatches:0};
      report.patches.forEach(function(patch,patchIndex){
         if(!patch.rect||!Number.isInteger(patch.rect.x0)||!Number.isInteger(patch.rect.y0))throw new Error("Invalid seam patch coordinates.");
         const images=(patch.images||[]).filter(function(im){return im.role==="PRE_MERGE_PANEL";});
         if(images.length!==2)throw new Error("Seam patch lacks two pre-merge images: "+patch.id);
         const ia=group.findIndex(function(p){return p.jobId===images[0].jobId;}),ib=group.findIndex(function(p){return p.jobId===images[1].jobId;});
         if(ia<0||ib<0||ia===ib)throw new Error("Invalid source identities in seam patch: "+patch.id);
         const edgeIndex=edges.findIndex(function(e){return e.i===ia&&e.j===ib||e.i===ib&&e.j===ia;});
         if(edgeIndex<0)return;
         const edge=edges[edgeIndex],a=ia===edge.i?images[0]:images[1],b=ia===edge.i?images[1]:images[0],w=a.data.width,h=a.data.height;
         if(w!==256||h!==256||b.data.width!==w||b.data.height!==h||a.data.pixels.length!==w*h||b.data.pixels.length!==w*h)
            throw new Error("Unexpected seam image dimensions: "+patch.id);
         const av=a.data.pixels,bv=b.data.pixels,heldOut=patchIndex%3===1;let used=0;
         for(let gy=0;gy<4;++gy)for(let gx=0;gx<4;++gx){
            const aa=[],bb=[],coordinates=[];
            for(let y=gy*64;y<(gy+1)*64;++y)for(let x=gx*64;x<(gx+1)*64;++x){const k=y*w+x;
               if(av[k]===null||bv[k]===null||!isFinite(av[k])||!isFinite(bv[k])||av[k]===0||bv[k]===0)continue;
               aa.push(Number(av[k]));bb.push(Number(bv[k]));coordinates.push({x:x,y:y});}
            if(aa.length<256)continue;
            const ma=numericMedian(aa),mb=numericMedian(bb),sa=robustSigma(aa),sb=robustSigma(bb),acceptedA=[],acceptedB=[],diff=[];let xsum=0,ysum=0;
            for(let k=0;k<aa.length;++k){if(aa[k]>ma+3*sa||bb[k]>mb+3*sb)continue;
               acceptedA.push(aa[k]);acceptedB.push(bb[k]);diff.push(aa[k]-edge.scale*bb[k]);xsum+=coordinates[k].x;ysum+=coordinates[k].y;}
            if(diff.length<100)continue;
            additions.push({edge:edgeIndex,sample:{x:patch.rect.x0+xsum/diff.length+0.5,y:patch.rect.y0+ysum/diff.length+0.5,
               a:numericMedian(acceptedA),b:numericMedian(acceptedB),difference:numericMedian(diff),noise:robustSigma(diff),count:diff.length,
               gx:patchIndex*5+(heldOut?0:1),gy:0,source:"PAIRED_SEAM_PIXELS_1",patchId:patch.id}});++used;
         }
         if(used){++stats.patches;stats.cells+=used;if(heldOut)++stats.heldOutPatches;}
      });
      const augmented=edges.map(function(edge){return Object.assign({},edge,{samples:edge.samples.slice()});});
      additions.forEach(function(item){augmented[item.edge].samples.push(item.sample);});
      return {edges:augmented,statistics:stats,samples:additions};
   }

   function boundedBackgroundSurface(edge,scales) {
      const n=edge.grid,values=[],valid=[];
      for(let i=0;i<n*n;++i){values.push(NaN);valid.push(false);}
      const measurements=[];
      edge.samples.forEach(function(s){
         if(s.count<100 || !isFinite(s.difference))return;
         // The median paired difference already removed edge.scale*B.
         // Account for small graph reconciliation differences without fitting
         // brightness from these background pixels.
         const value=scales[edge.i]*s.difference+(scales[edge.i]*edge.scale-scales[edge.j])*s.b;
         if(!isFinite(value))return;
         const k=s.gy*n+s.gx;values[k]=value;valid[k]=true;measurements.push(value);
      });
      if(measurements.length<Math.ceil(n*n*0.6))throw new Error('Insufficient valid background grid cells for a reliable spatial correction.');
      const fallback=numericMedian(measurements);
      for(let i=0;i<values.length;++i)if(!valid[i])values[i]=fallback;
      // A conservative neighbor blend regularizes noisy medians. This is a
      // bounded bilinear grid, not a claim to implement PMM's surface spline.
      let smoothed=values.slice();
      for(let pass=0;pass<3;++pass){
         const next=smoothed.slice();
         for(let y=0;y<n;++y)for(let x=0;x<n;++x){
            const k=y*n+x,neighbors=[];
            if(x>0)neighbors.push(smoothed[k-1]);if(x<n-1)neighbors.push(smoothed[k+1]);
            if(y>0)neighbors.push(smoothed[k-n]);if(y<n-1)neighbors.push(smoothed[k+n]);
            const average=neighbors.reduce(function(a,b){return a+b;},0)/neighbors.length;
            next[k]=valid[k]?0.85*values[k]+0.15*average:average;
         }
         smoothed=next;
      }
      const xs=[],ys=[];
      for(let x=0;x<n;++x)xs.push(edge.samples[x].x);
      for(let y=0;y<n;++y)ys.push(edge.samples[y*n].y);
      const residuals=[];
      edge.samples.forEach(function(s){if(valid[s.gy*n+s.gx]){
         const actual=scales[edge.i]*s.difference+(scales[edge.i]*edge.scale-scales[edge.j])*s.b;
         residuals.push(actual-smoothed[s.gy*n+s.gx]);
      }});
      return {xs:xs,ys:ys,values:smoothed,validCells:measurements.length,residualMAD:robustSigma(residuals),
         boundary:'CLAMP_TO_MEASURED_GRID',method:'REGULARIZED_BILINEAR_GRID_1'};
   }

   function backgroundSurfaceAt(surface,x,y) {
      if(surface.method==="DAMPED_BACKGROUND_1")return (1-surface.fraction)*backgroundSurfaceAt(surface.polynomial,x,y)+surface.fraction*backgroundSurfaceAt(surface.radial,x,y);
      if(surface.method==="JOINT_REGULARIZED_RADIAL_BACKGROUND_1")return smoothBackgroundBasis(x,y,surface).reduce(function(sum,v,k){return sum+v*surface.coefficients[k];},0);
      if(surface.method==='JOINT_OVERLAP_POLYNOMIAL_1'){
         const basis=backgroundBasis(x,y,surface.geometry,surface.degree);
         return surface.coefficients.reduce(function(sum,c,k){return sum+c*basis[k];},0);
      }
      const xs=surface.xs,ys=surface.ys,n=xs.length;
      x=Math.max(xs[0],Math.min(xs[n-1],x));y=Math.max(ys[0],Math.min(ys[n-1],y));
      let ix=0,iy=0;
      while(ix<n-2 && x>xs[ix+1])++ix;
      while(iy<n-2 && y>ys[iy+1])++iy;
      const tx=(x-xs[ix])/(xs[ix+1]-xs[ix]),ty=(y-ys[iy])/(ys[iy+1]-ys[iy]);
      const v=surface.values;
      return (1-ty)*((1-tx)*v[iy*n+ix]+tx*v[iy*n+ix+1])+ty*((1-tx)*v[(iy+1)*n+ix]+tx*v[(iy+1)*n+ix+1]);
   }

   // Keep generated coefficients in decimal notation. Native PixelMath rejected
   // JavaScript's lowercase e-7 literal in a background interpolation term.
   function pixelMathNumber(value) {
      const number=Number(value);
      if(!isFinite(number))throw new Error("Non-finite PixelMath coefficient.");
      const text=number.toPrecision(12),parts=text.toLowerCase().split("e");
      if(parts.length===1)return text;
      let mantissa=parts[0],sign="";
      if(mantissa.charAt(0)==="-"){sign="-";mantissa=mantissa.substring(1);}
      const point=mantissa.indexOf("."),digits=mantissa.replace(".","");
      const position=(point<0?mantissa.length:point)+Number(parts[1]);
      if(position<=0)return sign+"0."+new Array(1-position).join("0")+digits;
      if(position>=digits.length)return sign+digits+new Array(position-digits.length+1).join("0");
      return sign+digits.substring(0,position)+"."+digits.substring(position);
   }

   function backgroundSurfaceExpression(surface,rect) {
      if(surface.method==="DAMPED_BACKGROUND_1")return "(("+pixelMathNumber(1-surface.fraction)+"*"+backgroundSurfaceExpression(surface.polynomial,rect)+")+("+pixelMathNumber(surface.fraction)+"*"+backgroundSurfaceExpression(surface.radial,rect)+"))";
      if(surface.method==="JOINT_REGULARIZED_RADIAL_BACKGROUND_1"){
         const b=surface.bounds;
         const u="(min("+pixelMathNumber(b.x1)+",max("+pixelMathNumber(b.x0)+",x()+"+rect.x0+"))/"+pixelMathNumber(surface.width)+")";
         const v="(min("+pixelMathNumber(b.y1)+",max("+pixelMathNumber(b.y0)+",y()+"+rect.y0+"))/"+pixelMathNumber(surface.height)+")";
         const basis=["1",u,v];surface.nodes.forEach(function(node){const dx="("+u+"-"+pixelMathNumber(node[0])+")",dy="("+v+"-"+pixelMathNumber(node[1])+")",d="("+dx+"*"+dx+"+"+dy+"*"+dy+")";basis.push("(0.5*"+d+"*ln(max(0.00000000000000000001,"+d+")))");});
         return "("+surface.coefficients.map(function(c,k){return "("+pixelMathNumber(c)+"*"+basis[k]+")";}).join("+")+")";
      }
      if(surface.method==='JOINT_OVERLAP_POLYNOMIAL_1'){
         const g=surface.geometry,u='((x()+'+rect.x0+'-'+pixelMathNumber(g.cx)+')/'+pixelMathNumber(g.sx)+')';
         const v='((y()+'+rect.y0+'-'+pixelMathNumber(g.cy)+')/'+pixelMathNumber(g.sy)+')';
         const basis=['1',u,v,'('+u+'*'+u+')','('+u+'*'+v+')','('+v+'*'+v+')'];
         return '('+surface.coefficients.map(function(c,k){return '('+pixelMathNumber(c)+'*'+basis[k]+')';}).join('+')+')';
      }
      const xs=surface.xs,ys=surface.ys,n=xs.length;
      const x='min('+xs[n-1]+',max('+xs[0]+',x()+'+rect.x0+'))';
      const y='min('+ys[n-1]+',max('+ys[0]+',y()+'+rect.y0+'))';
      function lerp(a,b,t){return '('+pixelMathNumber(a)+'+('+pixelMathNumber(b-a)+')*('+t+'))';}
      function row(iy){
         let expression='';
         for(let ix=n-2;ix>=0;--ix){
            const part=lerp(surface.values[iy*n+ix],surface.values[iy*n+ix+1],'('+x+'-'+xs[ix]+')/'+(xs[ix+1]-xs[ix]));
            expression=expression?'iif('+x+'<='+xs[ix+1]+','+part+','+expression+')':part;
         }
         return expression;
      }
      let expression='';
      for(let iy=n-2;iy>=0;--iy){
         const t='('+y+'-'+ys[iy]+')/'+(ys[iy+1]-ys[iy]);
         const part='((1-('+t+'))*'+row(iy)+'+('+t+')*'+row(iy+1)+')';
         expression=expression?'iif('+y+'<='+ys[iy+1]+','+part+','+expression+')':part;
      }
      return expression;
   }

   function panelBackgroundSummary(details,group,canvas) {
      const edges=details.overlapEdges||[],models=details.panels||[],byId={};
      group.forEach(function(p){byId[p.jobId]=p;});
      function median(a){return a.length?numericMedian(a):null;}
      return models.map(function(model,index){
         const input=byId[model.jobId],path=input&&canonicalPath(input.solvedPath).toLowerCase();
         const bounds=path&&(canvas.boundsByPath||{})[path],terms=model.backgroundSurfaces||[];
         function delta(x,y){return terms.reduce(function(v,t){return v+t.sign*backgroundSurfaceAt(t.surface,x,y);},0);}
         const raw=[],adjust=[],matched=[],extent=[];
         edges.forEach(function(e){
            if(e.i!==index&&e.j!==index)return;
            (e.samples||[]).forEach(function(q){
               const sky=e.i===index?q.a:q.b;
               if(!(q.count>=100)||!Number.isFinite(sky)||!Number.isFinite(q.x)||!Number.isFinite(q.y))return;
               const shift=delta(q.x,q.y);
               if(!Number.isFinite(shift))return;
               raw.push(sky);adjust.push(shift);matched.push(sky*model.totalScale+shift);
            });
         });
         // Approximate extrema over a sampled bounding rectangle, not a
         // photometric sky measurement or a support-mask pixel census.
         if(bounds)for(let y=0;y<=16;++y)for(let x=0;x<=16;++x){
            const v=delta(bounds.x0+(bounds.x1-bounds.x0)*x/16,bounds.y0+(bounds.y1-bounds.y0)*y/16);
            if(Number.isFinite(v))extent.push(v);
         }
         return {jobId:model.jobId,scale:model.totalScale,cells:raw.length,raw:median(raw),shift:median(adjust),
            matched:median(matched),min:extent.length?Math.min.apply(null,extent):null,max:extent.length?Math.max.apply(null,extent):null};
      });
   }

   // Use measured 11x11 interior cells only. No extra XISF opens or edits.
   function fieldProfileSummary(details){
      const items=(details.backgroundValidation||{}).interiorSamples||[];
      return items.map(function(item){
         const model=(details.panels||[]).find(m=>m.jobId===item.jobId);
         const pts=(item.xyz||[]).filter(p=>p.length>=3&&p.every(Number.isFinite)&&p[2]>0);
         const xs=Array.from(new Set(pts.map(p=>p[0]))).sort((a,b)=>a-b);
         const ys=Array.from(new Set(pts.map(p=>p[1]))).sort((a,b)=>a-b);
         const r={jobId:item.jobId,samples:pts.length,rawEdgePct:null,matchedEdgePct:null};
         if(xs.length!==11||ys.length!==11||!model)return r;
         const inner=[],edge=[],innerAfter=[],edgeAfter=[];
         pts.forEach(function(p){
            const radius=Math.max(Math.abs(xs.indexOf(p[0])-5),Math.abs(ys.indexOf(p[1])-5));
            if(radius>2&&radius!==5)return;
            const v=p[2]*model.totalScale+(model.backgroundSurfaces||[]).reduce((s,t)=>s+t.sign*backgroundSurfaceAt(t.surface,p[0],p[1]),0);
            (radius===5?edge:inner).push(p[2]);
            if(Number.isFinite(v))(radius===5?edgeAfter:innerAfter).push(v);
         });
         function contrast(a,b){return a.length>=16&&b.length>=16&&numericMedian(b)>0?100*(numericMedian(a)/numericMedian(b)-1):null;}
         r.rawEdgePct=contrast(edge,inner);r.matchedEdgePct=contrast(edgeAfter,innerAfter);
         return r;
      });
   }

   function logPanelBackgroundSummary(filter,details,group,canvas,reused) {
      try{
         const panels=panelBackgroundSummary(details,group,canvas);
         const report={filter:filter,reused:reused,reference:details.overlapReferenceJobId||null,
            selectedModel:details.backgroundValidation&&details.backgroundValidation.selected||null,panels:panels,
            interior:details.backgroundValidation&&details.backgroundValidation.fields,
            panelWarnings:(details.panels||[]).filter(m=>m.reviewReason).map(m=>m.jobId+": "+m.reviewReason),
            heldOut:details.backgroundValidation&&details.backgroundValidation.selectedHeldOut,
            seamReview:details.backgroundValidation&&details.backgroundValidation.seamReview};
         try{
            report.fieldProfiles=fieldProfileSummary(details);
            const edge=report.fieldProfiles.map(p=>p.rawEdgePct).filter(Number.isFinite);
            report.medianRawEdgePct=edge.length?numericMedian(edge):null;
            console.noteln("FIELD "+filter+" — outer ring vs center (%), pre-match and model prediction. Sky structure is included: "+JSON.stringify(report.fieldProfiles));
         }catch(err){console.warningln("Field summary unavailable: "+err);}
         if(betaRun){if(!betaRun.panelBackgroundSummary)betaRun.panelBackgroundSummary=[];betaRun.panelBackgroundSummary.push(report);}
         const fmt=function(x){return Number.isFinite(x)?x.toExponential(4):"n/a";};
         console.noteln("<end><cbr>BACKGROUND "+filter+" ("+(reused?"reused":"fresh")+") reference "+(report.reference||"none")+
            "; sampled linear levels: overlap medians and approximate shift range across each projected bounding box.");
         panels.forEach(function(p){
            console.noteln("BACKGROUND "+p.jobId+" scale="+fmt(p.scale)+" cells="+p.cells+" raw="+fmt(p.raw)+
               " additive shift="+fmt(p.shift)+" matched="+fmt(p.matched)+" bounds shift=["+fmt(p.min)+", "+fmt(p.max)+"]");
         });
      }catch(e){console.warningln("Could not summarize "+filter+" background: "+e);}
   }

   function panelBackgroundExpression(model,rect) {
      const terms=model.backgroundSurfaces||[];
      return terms.length?terms.map(function(t){return '('+pixelMathNumber(t.sign)+'*'+backgroundSurfaceExpression(t.surface,rect)+')';}).join('+'):'0';
   }

   // A rotated narrow footprint can leave the corners of its bounding
   // box empty. Require a connected band of measurements along the full join.
   function continuousBackgroundStrip(edge,cells) {
      const box=edge.overlap,g=edge.grid;
      if(!box||!Number.isInteger(g)||g<5||cells.length<2*g||
         !(box.width>0&&box.height>0)||Math.max(box.width,box.height)<2.5*Math.min(box.width,box.height))return false;
      const vertical=box.height>box.width,lines=[];
      for(let j=0;j<g;++j)lines.push([]);
      for(const c of cells){
         const u=vertical?c.gx:c.gy,v=vertical?c.gy:c.gx;
         if(!Number.isInteger(u)||!Number.isInteger(v)||u<0||u>=g||v<0||v>=g||
            lines[v].indexOf(u)>=0)return false;
         lines[v].push(u);
      }
      for(let j=0;j<g;++j){
         const line=lines[j];
         if(line.length<2||Math.max.apply(null,line)-Math.min.apply(null,line)+1!==line.length)return false;
         if(j>0&&!line.some(function(x){return lines[j-1].indexOf(x)>=0;}))return false;
      }
      return true;
   }

   function selectBackgroundEdges(count,edges,root) {
      const usable=[],graph=disjointSet(count);
      edges.forEach(function(edge){
         const cells=edge.samples.filter(function(s){return s.count>=100&&isFinite(s.x)&&isFinite(s.y)&&isFinite(s.difference)&&isFinite(s.b);});
         const valid=cells.length,boxMinimum=Math.max(6,Math.ceil(Math.pow(edge.grid||0,2)*0.6));
         const strip=valid<boxMinimum&&continuousBackgroundStrip(edge,cells);
         const required=strip?2*edge.grid:boxMinimum;
         edge.backgroundRule=strip?"CONTIGUOUS_STRIP":"BOX_AREA";
         if(strip)console.noteln("<end><cbr>Continuous strip: panels "+(edge.i+1)+" / "+(edge.j+1)+"; "+valid+" cells spanning all "+edge.grid+" slices; bounding-box minimum was "+boxMinimum+".");
         edge.backgroundSampleCount=valid;edge.backgroundRequiredSamples=required;
         edge.backgroundUse=valid>=required?"JOINT_BACKGROUND":"PHOTOMETRY_ONLY";
         if(valid>=required){usable.push(edge);graph.unite(edge.i,edge.j);}
         else console.warningln("<end><cbr>Photometry-only overlap: panels "+(edge.i+1)+" / "+(edge.j+1)+"; "+valid+" / "+required+" usable background cells. Stellar constraint retained; background correction requires other connected overlaps.");
      });
      const disconnected=[];for(let i=0;i<count;++i)if(graph.find(i)!==graph.find(root))disconnected.push(i+1);
      if(disconnected.length)throw new Error("Background overlap graph is disconnected: panels "+disconnected.join(", ")+" lack a reliable background path to reference panel "+(root+1)+". Stellar matches alone cannot establish background correction. Integrations and completed filter mosaics were kept.");
      return usable;
   }

   function estimateOverlapNormalization(projectedPaths,group,canvas,referenceExposureSeconds,progress) {
      const count=group.length,edges=[],bounds=canvas.boundsByPath||{};
      if(count===1)return {referenceIndex:0,referenceJobId:group[0].jobId,edges:[],transforms:[{scale:1,offset:0,connected:true,backgroundSurfaces:[]}]};
      for(let i=0;i<count;++i)for(let j=i+1;j<count;++j){
         const overlap=intersectBounds(bounds[canonicalPath(group[i].solvedPath).toLowerCase()],bounds[canonicalPath(group[j].solvedPath).toLowerCase()],canvas.specification.width,canvas.specification.height);
         if(!overlap)continue;
         reportMosaicStep(progress,group[0].filter+"/MATCH","Measuring "+group[i].jobId+" / "+group[j].jobId,
            i*(2*count-i-1)/2+j-i,count*(count-1)/2);
         const measured=samplePhotometricOverlap(projectedPaths[i],projectedPaths[j],overlap,progress,{panelA:group[i],panelB:group[j],canvas:canvas});
         if(!measured){console.warningln('<end><cbr>Rejected photometry edge: '+group[i].jobId+' / '+group[j].jobId+' (too few reliable, spatially distributed stars).');continue;}
         const edge={i:i,j:j,scale:measured.fit.scale,uncertainty:measured.fit.uncertainty,scatter:measured.fit.scatter,
            stars:measured.fit.stars,cells:measured.fit.cells,samples:measured.samples,grid:measured.grid,overlap:overlap};
         edges.push(edge);
         console.noteln('<end><cbr>Stellar scale '+group[i].jobId+' <- '+group[j].jobId+': '+edge.scale.toFixed(6)+', stars='+edge.stars+', cells='+edge.cells+', log scatter='+edge.scatter.toFixed(5));
         checkpointRunLog();
      }
      let root=0,best=-1;
      for(let i=0;i<count;++i){let score=0;edges.forEach(function(e){if(e.i===i||e.j===i)score+=e.stars;});if(score>best){best=score;root=i;}}
      let scales;
      try { scales=solvePhotometricGraph(count,edges,root); }
      catch(graphError){
         const failure={filter:group[0].filter,panels:group.map(function(p){return p.jobId;}),
            isolatedJobs:(function(){const d=disjointSet(count);edges.forEach(e=>d.unite(e.i,e.j));return group.filter((p,i)=>d.find(i)!==d.find(root)).map(p=>p.jobId);})(),
            edges:edges.map(function(e){return {i:e.i,j:e.j,stars:e.stars,cells:e.cells,scale:e.scale,scatter:e.scatter};})};
         const error=new Error(group[0].filter+" photometric matching: "+edges.length+
            " accepted overlap edges for "+count+" panels. "+graphError+
            " Isolated jobs: "+failure.isolatedJobs.join(", ")+". Integrated masters and good filter mosaics were kept; no brightness fallback was applied.");
         error.photometryFailure=failure;throw error;
      }
      const backgroundEdges=selectBackgroundEdges(count,edges,root);
      const evidence=loadBoundaryEvidence(parentDirectory(parentDirectory(parentDirectory(projectedPaths[0]))),group,canvas);
      let fittedEdges=backgroundEdges,boundaryStats=null,boundarySamples=null;
      if(evidence){const augmented=boundaryEvidenceCells(evidence.report,backgroundEdges,group);fittedEdges=augmented.edges;boundaryStats=augmented.statistics;boundarySamples=augmented.samples;
         console.noteln("<end><cbr>Boundary evidence: "+JSON.stringify(boundaryStats)+"; entire diagnostic patches are assigned together to training or validation.");}
      const fields=samplePanelInteriors(projectedPaths,group,canvas,progress);
      const joint=solveValidatedBackground(count,fittedEdges,root,scales,canvas,fields,progress);
      joint.validation.boundaryEvidence=evidence?{fingerprint:evidence.fingerprint,statistics:boundaryStats,samples:boundarySamples}:null;
      // Small replay record: cell coordinates and linear patch medians, no image copies.
      joint.validation.interiorSamples=fields.map(function(f){
         return {jobId:f.job,xyz:f.points.map(function(p){return [p.x,p.y,p.raw];})};
      });
      joint.validation.stellarEdges=edges.length;joint.validation.backgroundEdges=backgroundEdges.length;
      joint.validation.photometryOnlyEdges=edges.filter(function(e){return e.backgroundUse==="PHOTOMETRY_ONLY";}).map(function(e){return {i:e.i,j:e.j,validSamples:e.backgroundSampleCount,requiredSamples:e.backgroundRequiredSamples};});
      const transforms=group.map(function(_,i){return {scale:scales[i],offset:0,connected:true,
         backgroundSurfaces:i===root?[]:[{surface:joint.surfaces[i],sign:1}]};});
      // Stellar and background constraints have separate quality requirements.
      edges.forEach(function(e){
         // An excluded edge can still reveal a visible seam after fitting.
         e.backgroundDiagnosticOnly=e.backgroundUse==="PHOTOMETRY_ONLY";
         const residuals=[];
         e.samples.forEach(function(s){if(!(s.count>=100)||!isFinite(s.x)||!isFinite(s.y)||!isFinite(s.difference)||!isFinite(s.b))return;
            function correction(index){return transforms[index].backgroundSurfaces.reduce(function(sum,t){return sum+t.sign*backgroundSurfaceAt(t.surface,s.x,s.y);},0);}
            const d=scales[e.i]*s.difference+(scales[e.i]*e.scale-scales[e.j])*s.b;
            residuals.push(d+correction(e.i)-correction(e.j));
         });
         if(!residuals.length){e.backgroundQuality="NO_VALID_SAMPLES";return;}
         e.positiveResidualCount=residuals.filter(function(r){return r>0;}).length;
         e.residualCount=residuals.length;
         e.correctedBackgroundPeak=Math.max.apply(null,residuals.map(function(r){return Math.abs(r);}));
         e.correctedBackgroundMedian=numericMedian(residuals);e.correctedBackgroundMAD=robustSigma(residuals);
         const baseline=numericMedian(e.samples.filter(function(s){return s.count>=100&&isFinite(s.a);}).map(function(s){return Math.abs(scales[e.i]*s.a);}));
         e.backgroundMedianTolerance=Math.max(5e-6,0.005*(isFinite(baseline)?baseline:0),3*e.correctedBackgroundMAD/Math.sqrt(Math.max(1,residuals.length)));
         e.backgroundQuality=Math.abs(e.correctedBackgroundMedian)>e.backgroundMedianTolerance?'REVIEW_REQUIRED':'MEDIAN_WITHIN_TOLERANCE';
         if(e.backgroundDiagnosticOnly)e.backgroundQuality="INSUFFICIENT_SAMPLES_NOT_USED";
         if(e.backgroundDiagnosticOnly&&residuals.length>=6&&Math.abs(e.correctedBackgroundMedian)>e.backgroundMedianTolerance)
            console.warningln("<end><cbr>Unfitted overlap discrepancy (diagnostic only): "+group[e.i].jobId+" / "+group[e.j].jobId+"; inspect this join.");
         if(e.backgroundQuality==='REVIEW_REQUIRED')joint.validation.seamReview=true;
         if(e.backgroundQuality==='REVIEW_REQUIRED')console.warningln('<end><cbr>Overlap background needs review: '+group[e.i].jobId+' / '+group[e.j].jobId+'; median='+e.correctedBackgroundMedian.toExponential(4)+', tolerance='+e.backgroundMedianTolerance.toExponential(4)+'. See the matching diagnostics; completion does not certify seam quality.');
         console.noteln('<end><cbr>Background residual '+group[e.i].jobId+' / '+group[e.j].jobId+': median='+e.correctedBackgroundMedian.toExponential(4)+', MAD='+e.correctedBackgroundMAD.toExponential(4)+', peak abs='+e.correctedBackgroundPeak.toExponential(4)+', positive='+e.positiveResidualCount+'/'+e.residualCount+', '+e.backgroundUse+' ('+e.backgroundRule+')');
      });
      return {referenceIndex:root,referenceJobId:group[root].jobId,edges:edges,transforms:transforms,backgroundValidation:joint.validation};
   }

   function noiseCacheFromPreviousState(previousState, panels) {
      const cache = {};
      if (!previousState || !Array.isArray(previousState.filters)) return cache;
      const pathByJob = {};
      for (let i = 0; i < panels.length; ++i) pathByJob[panels[i].jobId] = canonicalPath(panels[i].masterPath).toLowerCase();
      for (let f = 0; f < previousState.filters.length; ++f) {
         const weights = previousState.filters[f].weights;
         const details = weights && Array.isArray(weights.panels) ? weights.panels : [];
         for (let d = 0; d < details.length; ++d) {
            const path = pathByJob[details[d].jobId];
            if (path && isFinite(details[d].noise) && details[d].noise > 0) cache[path] = details[d].noise;
         }
      }
      return cache;
   }

   function estimateNoiseCached(panel, cache) {
      const key = canonicalPath(panel.masterPath).toLowerCase();
      if (isFinite(cache[key]) && cache[key] > 0) return cache[key];
      const noise = estimateNoise(panel.masterPath);
      cache[key] = noise;
      return noise;
   }


   function uniqueCaseViewId(base) {
      const existing = windowIds();
      let candidate = base, suffix = 1;
      while (existing[candidate] !== undefined) candidate = base + "_" + String(suffix++);
      return candidate;
   }

   function assignMasterLightId(window, filter) {
      const desired = masterLightId(filter);
      if (window.mainView.id === desired) return;
      ImageWindow.windows.forEach(function(other) {
         if (other.mainView.id === desired) {
            // Preserve an already-open version instead of closing it or letting
            // the current master acquire a misleading _1 suffix.
            other.mainView.id = uniqueCaseViewId(desired + "_previous");
         }
      });
      window.mainView.id = desired;
   }

   function masterLightId(filter) {
      const key = String(filter).toUpperCase();
      return "MasterLight_" + (key === "HA" ? "Ha" : safeKey(key));
   }

   function applyCommonColorSupport(filters, projectDirectory) {
      const byFilter={};filters.forEach(function(item){byFilter[String(item.filter).toUpperCase()]=item;});
      [["R","G","B"],["SII","HA","OIII"]].forEach(function(names){
         names=names.filter(function(name){return byFilter[name];});
         if(!names.length)return;
         let support=null;
         try {
            for(let i=0;i<names.length;++i){
               let windows=[];
               try {
                  const item=byFilter[names[i]];
                  windows=ImageWindow.open(resolveInputPath(item.coveragePath));
                  if(!windows||windows.length!==1)throw new Error("Cannot read channel support");
                  const view=windows[0].mainView;
                  if(!support)support=pixelMathCreateGrayImage("iif(abs($T)>1e-12,1,0)",view.image.width,view.image.height,uniqueViewId("AH_COMMON_SUPPORT"),view);
                  else pixelMathApplyInPlace("$T*iif(abs("+view.id+")>1e-12,1,0)",support.mainView);
               } finally {(windows||[]).forEach(function(w){w.forceClose();});}
            }
            const maskRoot=projectOutputPath(projectDirectory,"mosaic/common_support");ensureDirectory(maskRoot);
            const maskPath=maskRoot+"/CommonSupport_"+(names.length===3?(names[0]==="R"?"RGB":"SHO"):names.join("_"))+".xisf";
            if(!support.saveAs(maskPath,false,false,true,false))throw new Error("Cannot save common support mask");
            names.forEach(function(name){byFilter[name].commonColorFootprint=names.join("+");byFilter[name].commonSupportPath=maskPath;});
            console.noteln("<end><cbr>Saved common "+names.join("/")+" support mask; individual channel masters retain all their coverage.");
         } finally {if(support&&!support.isNull)support.forceClose();}
      });
   }


   function retireLegacyFinalMasters(projectDirectory, filters) {
      // Delete only paths explicitly indexed by the former AstroHog final set,
      // after corresponding new products exist. Never scan/delete recursively.
      const root=projectOutputPath(projectDirectory,"mosaic/final_masters");
      const index=root+"/RGBSHO-final-masters.json";
      if(!fileExists(index))return;
      try {
         const saved=readJson(index);
         if(!Array.isArray(saved.masters)||typeof saved.generatorVersion!=="string")return;
         let remaining=false;
         saved.masters.forEach(function(item){
            const replacement=filters.filter(function(f){return String(f.filter).toUpperCase()===String(item.filter).toUpperCase();});
            const expected=root+"/master_"+safeKey(item.filter)+".xisf";
            if(canonicalPath(item.masterPath)!==canonicalPath(expected)||!replacement.length||!fileExists(replacement[0].masterPath)){remaining=true;return;}
            if(fileExists(expected))File.remove(expected);
         });
         // Preserve any legacy visual previews and their index; these may be
         // edited user products, so this release only retires indexed filter masters.
         if(!remaining && (!saved.visualPreviews || !saved.visualPreviews.length))File.remove(index);
      }catch(error){console.warningln("<end><cbr>Legacy output cleanup retained files: "+error);}
   }

   // A small sampled planning map, not a rejection/exposure map for individual pixels.
   function panelDepthOverview(group,paths,canvas,project){
      const W=canvas.specification.width,H=canvas.specification.height,step=Math.max(1,Math.ceil(Math.max(W,H)/480));
      const w=Math.ceil(W/step),h=Math.ceil(H/step),counts=new Float32Array(w*h),secs=new Float64Array(w*h);
      const folder=projectOutputPath(project,"maps");ensureDirectory(folder);
      const base=folder+"/PanelDepth_"+safeKey(group[0].filter),stamp=base+".recipe.json";
      const signature=JSON.stringify(["depth2-local",canvasGeometrySpecification(canvas),group.map((p,i)=>[p.solvedPath,paths[i],p.revision,p.registeredCount,p.exposureSeconds])]);
      if(fileExists(stamp)){
         let cached=null;try{cached=readJson(stamp);}catch(e){}
         if(cached&&cached.signature===signature&&fileExists(base+".xisf")&&fileExists(base+".svg"))return base+".xisf";
         File.remove(stamp);
      }
      group.forEach(function(panel,i){
         const path=projectedPanelSupport(panel.solvedPath,paths[i]+".support.xisf",canvas);
         const li=projectionLocalRect(path,W,H);
         const wins=ImageWindow.open(path);
         try{
            const im=wins[0].mainView.image;
            if(im.width!==li.width||im.height!==li.height)throw Error("Unexpected panel support geometry");
            for(let y=0;y<h;++y){
               const yy=Math.min(H-1,y*step+Math.floor(step/2));
               const row=new Float32Array(W);
               if(yy>=li.y0&&yy<li.y1){
                  const seg=readImageSamples(im,new Rect(0,yy-li.y0,li.width,yy-li.y0+1),0);
                  row.set(seg,li.x0);
               }
               for(let x=0;x<w;++x)if(row[Math.min(W-1,x*step+Math.floor(step/2))]>.5){
                  counts[y*w+x]+=panel.registeredCount;
                  secs[y*w+x]+=panel.exposureSeconds>0?panel.registeredCount*panel.exposureSeconds:NaN;
               }
               if(!(y%32))processEvents();
            }
         } finally{wins.forEach(v=>v.forceClose());}
      });
      const win=new ImageWindow(w,h,1,32,true,false,uniqueViewId("PanelSubs"));
      try{
         win.mainView.beginProcess(UndoFlag_NoSwapFile);
         try{writeImageSamples(win.mainView.image,counts,new Rect(0,0,w,h),0);}finally{win.mainView.endProcess();}
         if(!win.saveAs(base+".xisf",false,false,true,false))throw Error("Cannot save panel count overview");
      }finally{win.forceClose();}
      const scale=3,svg=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+Math.max(w*scale,480)+' '+(h*scale+52)+'"><rect width="100%" height="100%" fill="#101820"/>'];
      let max=1;counts.forEach(n=>{if(n>max)max=n;});
      for(let y=0;y<h;++y)for(let x=0;x<w;){
         const i=y*w+x,n=counts[i],t=secs[i];let end=x+1;
         while(end<w&&counts[y*w+end]===n&&String(secs[y*w+end])===String(t))++end;
         if(n)svg.push('<rect x="'+x*scale+'" y="'+y*scale+'" width="'+(end-x)*scale+'" height="'+scale+'" fill="hsl('+Math.round(220-170*n/max)+',65%,45%)"><title>'+n+' subs; '+(isFinite(t)?(t/3600).toFixed(2)+' hours':'time unknown')+'</title></rect>');
         x=end;
      }
      // Place a label on a real member of each sizeable connected region.
      const seen=new Uint8Array(w*h);
      for(let i=0;i<counts.length;++i)if(counts[i]&&!seen[i]){
         let q=[i],sx=0,sy=0;seen[i]=1;
         for(let j=0;j<q.length;++j){let p=q[j],x=p%w,y=Math.floor(p/w);sx+=x;sy+=y;
            [x>0?p-1:-1,x+1<w?p+1:-1,y>0?p-w:-1,y+1<h?p+w:-1].forEach(v=>{if(v>=0&&!seen[v]&&counts[v]===counts[i]&&String(secs[v])===String(secs[i])){seen[v]=1;q.push(v);}});
         }
         if(q.length<60)continue;sx/=q.length;sy/=q.length;let best=i,d=Infinity;
         q.forEach(p=>{const dx=p%w-sx,dy=Math.floor(p/w)-sy,dd=dx*dx+dy*dy;if(dd<d){d=dd;best=p;}});
         svg.push('<text x="'+(best%w*scale)+'" y="'+(Math.floor(best/w)*scale)+'" text-anchor="middle" font-family="sans-serif" font-size="13" fill="white" stroke="#14202a" stroke-width="2" paint-order="stroke">'+counts[i]+'</text>');
      }
      svg.push('<g fill="white" font-family="sans-serif" font-size="14"><text x="8" y="'+(h*scale+20)+'">'+safeKey(group[0].filter)+' | Registered subs per panel footprint</text><text x="8" y="'+(h*scale+42)+'">Hover for nominal time. Dither and pixel rejection are not counted.</text></g></svg>');
      writeTextFile(base+".svg",svg.join("\n"));saveJson(stamp,{signature:signature});return base+".xisf";
   }

   function mapOutputs(filters,kind){
      const out=[];
      filters.forEach(function(f){
         [["Coverage",f.coveragePath],["WeightSum",f.weightMapPath],["PanelSubs",f.panelDepthPath]].forEach(function(pair){
            if(pair[1]&&(!kind||pair[0]===kind))out.push({isMap:true,label:pair[0]+"_"+f.filter,masterPath:pair[1],reused:f.mapReused===true});
         });
      });
      return out;
   }
   function displayBudget(s){
      const G=1024*1024*1024;
      if(!(s.totalBytes>8*G)||!(s.availableBytes>0))return 0;
      return Math.max(0,s.availableBytes-Math.max(2*G,.2*s.totalBytes)-Math.max(G,.12*s.availableBytes));
   }
   function uncroppedDisplayItems(filters){
      return (filters||[]).filter(f=>f.uncroppedMasterPath && f.uncroppedMasterPath!==f.masterPath).map(f=>({
         filter:f.filter,label:"Uncropped_"+f.filter,masterPath:f.uncroppedMasterPath,isUncropped:true,reused:true
      }));
   }
   function openFinalMasters(filters,progress,enabled,project,inspectOnly){
      const ordered=filters.slice().sort(function(a,b){
         function rank(x){return x.isUncropped?3:x.isMap?2:/^(RGB|SHO|HOO)$/.test(x.filter)?1:0;}
         return rank(a)-rank(b);
      });
      const rows=ordered.map(i=>({label:i.label||masterLightId(i.filter),path:i.masterPath,state:"saved"}));
      logDirectory(project);
      const indexPath=projectOutputPath(project,"logs/AstroHog-output-index.json");
      if(!inspectOnly)saveJson(indexPath,{outputs:rows});
      let remaining=enabled?displayBudget(resourceSnapshot()):0;
      for(let n=0;n<ordered.length;++n){
         const item=ordered[n],rec=rows[n];if(progress)progress(n,rows.length,item);
         try{
            if(!enabled){rec.state="saved only";continue;}
            const path=canonicalPath(item.masterPath).toLowerCase();
            const existing=ImageWindow.windows.filter(w=>w.filePath&&canonicalPath(w.filePath).toLowerCase()===path);
            if(item.reused&&existing.length){existing[0].show();rec.state="already open";continue;}
            const available=Math.min(remaining,displayBudget(resourceSnapshot()));
            if(!available){rec.state="deferred: RAM";continue;}
            const h=betaHeader(item.masterPath),size=h.width*h.height*h.channels*4;
            if(!(size>0)||1.5*size+128*1024*1024>available){rec.state="deferred: RAM";continue;}
            const windows=ImageWindow.open(resolveInputPath(item.masterPath));
            if(!windows||windows.length!==1)throw Error("Expected one output image");
            remaining-=size;
            if(item.isMap||item.isUncropped)windows[0].mainView.id=uniqueViewId(rec.label);
            else{if(/\.fits?$/i.test(item.masterPath))restoreNativeAstrometry(windows[0]);assignMasterLightId(windows[0],item.filter);}
            windows[0].show();rec.state="opened";
         }catch(e){rec.state="open failed";rec.error=String(e);if(resourceIsOOM(e,""))remaining=0;
            if(betaRun){if(!betaRun.openWarnings)betaRun.openWarnings=[];betaRun.openWarnings.push({path:item.masterPath,error:String(e)});}
            console.warningln("Saved output could not open: "+item.masterPath+": "+e);}
      }
      if(!inspectOnly)saveJson(indexPath,{outputs:rows});const deferred=rows.filter(r=>r.state==="deferred: RAM").length;
      if(!inspectOnly&&betaRun){betaRun.displayDeferred=deferred;betaRun.outputDisplay=rows;}
      rows.forEach(r=>console.noteln("Output "+r.label+" — "+r.state+": "+r.path));
      if(!inspectOnly)console.noteln("Output index: "+indexPath+"; "+deferred+" windows left on disk for RAM.");
      return rows;
   }

   function finalPanelModels(group, referenceExposureSeconds, overlapModel, noiseCache) {
      const models = [];
      let maxWeight = 0;
      for (let index = 0; index < group.length; ++index) {
         const exposureScale = 1; // Stellar flux measures the actual integrated-panel scale.
         const transform = overlapModel.transforms[index] || { scale: 1, offset: 0, connected: false };
         const totalScale = exposureScale * transform.scale;
         const noise = estimateNoiseCached(group[index], noiseCache);
         let effectiveNoise = noise;
         if (isFinite(effectiveNoise) && effectiveNoise > 0) effectiveNoise *= Math.abs(totalScale);
         let rawWeight = (isFinite(effectiveNoise) && effectiveNoise > 0) ? 1 / (effectiveNoise * effectiveNoise) : 1;
         if (!(rawWeight > 0) || !isFinite(rawWeight)) rawWeight = 1;
         maxWeight = Math.max(maxWeight, rawWeight);
         models.push({
            jobId: group[index].jobId,
            exposureSeconds: group[index].exposureSeconds,
            normalizationScale: exposureScale,
            photometricScale: transform.scale,
            backgroundOffset: transform.offset,
            backgroundSurfaces: transform.backgroundSurfaces || [],
            backgroundGradientX: transform.gx || 0,
            backgroundGradientY: transform.gy || 0,
            totalScale: totalScale,
            overlapConnected: transform.connected,
            noise: noise,
            effectiveNoise: effectiveNoise,
            rawWeight: rawWeight
         });
      }
      if (!(maxWeight > 0) || !isFinite(maxWeight)) maxWeight = 1;
      for (let i = 0; i < models.length; ++i) models[i].weight = models[i].rawWeight / maxWeight;
      return models;
   }

   function filterWorkingRect(group, canvas) {
      const width = canvas.specification.width;
      const height = canvas.specification.height;
      const map = canvas.boundsByPath || {};
      let x0 = width, y0 = height, x1 = 0, y1 = 0, found = false;
      for (let index = 0; index < group.length; ++index) {
         const key = canonicalPath(group[index].solvedPath).toLowerCase();
         const b = map[key];
         if (!b) continue;
         x0 = Math.min(x0, b.x0);
         y0 = Math.min(y0, b.y0);
         x1 = Math.max(x1, b.x1);
         y1 = Math.max(y1, b.y1);
         found = true;
      }
      if (!found)
         return { x0: 0, y0: 0, x1: width, y1: height, width: width, height: height };
      const margin = 3;
      x0 = Math.max(0, Math.floor(x0) - margin);
      y0 = Math.max(0, Math.floor(y0) - margin);
      x1 = Math.min(width, Math.ceil(x1) + margin);
      y1 = Math.min(height, Math.ceil(y1) + margin);
      if (x1 <= x0 || y1 <= y0) throw new Error("Invalid filter-local working rectangle.");
      return { x0: x0, y0: y0, x1: x1, y1: y1, width: x1 - x0, height: y1 - y0 };
   }

   function openCroppedProjection(path, workingRect, imageId) {
      // Callers may pass {x0,y0,x1,y1} without width/height, with fractional
      // edges: derive an integer request rectangle defensively.
      const request = {
         x0: Math.floor(workingRect.x0), y0: Math.floor(workingRect.y0),
         x1: Math.ceil(workingRect.x1), y1: Math.ceil(workingRect.y1)
      };
      request.width = request.x1 - request.x0; request.height = request.y1 - request.y0;
      if (!(request.width > 0) || !(request.height > 0)) throw new Error("Empty projection crop: " + path);
      resourceGuardAllocation("openCroppedProjection",resourceGeometry([path]).imageBytes*2+256*1024*1024);
      let sourceWindows = [];
      let localWindow = null;
      try {
         sourceWindows = ImageWindow.open(resolveInputPath(path));
         if (!sourceWindows || sourceWindows.length !== 1) throw new Error("Cannot open reprojected panel: " + path);
         const sourceImage = sourceWindows[0].mainView.image;
         const local = projectionLocalRect(path, sourceImage.width, sourceImage.height);
         if (sourceImage.width !== local.width || sourceImage.height !== local.height)
            throw new Error("Reprojected panel does not match its geometry sidecar: " + path);
         localWindow = new ImageWindow(request.width, request.height, 1, 32, true, false, uniqueViewId(imageId));
         // Areas outside the panel-local file are zero, identical to a
         // full-canvas projection outside this panel's footprint.
         const ix0 = Math.max(request.x0, local.x0), ix1 = Math.min(request.x1, local.x1);
         const iy0 = Math.max(request.y0, local.y0), iy1 = Math.min(request.y1, local.y1);
         localWindow.mainView.beginProcess(UndoFlag_NoSwapFile);
         try {
            if (ix1 > ix0 && iy1 > iy0) {
               for (let y = iy0; y < iy1; y += 64) {
                  const hi = Math.min(iy1, y + 64);
                  const samples = readImageSamples(sourceImage, new Rect(ix0 - local.x0, y - local.y0, ix1 - local.x0, hi - local.y0), 0);
                  writeImageSamples(localWindow.mainView.image, samples,
                     new Rect(ix0 - request.x0, y - request.y0, ix1 - request.x0, hi - request.y0), 0);
               }
            }
         } finally { localWindow.mainView.endProcess(); }
         return localWindow;
      } catch (error) {
         if (localWindow && !localWindow.isNull) localWindow.forceClose();
         throw error;
      } finally {
         for (let index = 0; index < sourceWindows.length; ++index)
            if (!sourceWindows[index].isNull) sourceWindows[index].forceClose();
      }
   }

   function embedLocalProduct(localView, outputPath, imageId, canvas, workingRect) {
      let outputWindow = null;
      try {
         outputWindow = new ImageWindow(canvas.specification.width, canvas.specification.height, 1, 32, true, false, uniqueCaseViewId(imageId + "_working"));
         const outputView = outputWindow.mainView;
         const outputImage = outputView.image;
         const localImage = localView.image;
         const stripeHeight = workingRect.width > 10000 ? 96 : 160;
         outputView.beginProcess(UndoFlag_NoSwapFile);
         try {
            for (let y = 0; y < workingRect.height; y += stripeHeight) {
               const h = Math.min(stripeHeight, workingRect.height - y);
               const localRect = new Rect(0, y, workingRect.width, y + h);
               const globalRect = new Rect(workingRect.x0, workingRect.y0 + y, workingRect.x1, workingRect.y0 + y + h);
               const samples = readImageSamples(localImage, localRect, 0);
               outputImage.setSamples(samples, globalRect, 0);
            }
         } finally { outputView.endProcess(); }
         applyCanvasMetadataToWindow(outputWindow, canvas);
         if (imageId.indexOf("MasterLight_") === 0)
            assignMasterLightId(outputWindow, imageId.substring("MasterLight_".length));
         if (!outputWindow.saveAs(outputPath, false, false, true, false)) throw new Error("Cannot save mosaic product: " + outputPath);
      } finally {
         if (outputWindow && !outputWindow.isNull) outputWindow.forceClose();
      }
   }

   function pixelMathApplyInPlace(expression, targetView, band) {
      const process = new PixelMath;
      process.expression = expression;
      process.expression1 = "";
      process.expression2 = "";
      process.expression3 = "";
      process.useSingleExpression = true;
      process.symbols = "";
      process.generateOutput = true;
      process.singleThreaded = false;
      process.use64BitWorkingImage = false;
      process.rescale = false;
      process.truncate = false;
      process.createNewImage = false;
      // The false argument disables swap-file generation for process undo data.
      if (!(band ? process.executeOn(targetView,false) : betaNative(process,betaValue(function(){return process.constructor.name;}),function(){return process.executeOn(targetView, false);}))) throw new Error("PixelMath accumulation failed.");
   }

   function updateCoverageRectangle(heights, stack, samples, offset, width, y, best) {
      for(let x=0;x<width;++x)heights[x]=samples[offset+x]>0.5?heights[x]+1:0;
      let top=0;
      for(let x=0;x<=width;++x){
         const height=x<width?heights[x]:0;
         while(top>0 && heights[stack[top-1]]>=height){
            const h=heights[stack[--top]],left=top>0?stack[top-1]+1:0,area=h*(x-left);
            if(area>best.area)Object.assign(best,{x0:left,y0:y-h+1,x1:x,y1:y+1,width:x-left,height:h,area:area});
         }
         if(x<width)stack[top++]=x;
      }
   }

   function maximumCoverageRectangle(image,progress) {
      const width=image.width,height=image.height,heights=new Uint32Array(width),stack=new Int32Array(width),best={area:0};
      for(let y=0;y<height;y+=64){
         const rows=Math.min(64,height-y),samples=readImageSamples(image,new Rect(0,y,width,y+rows),0);
         for(let row=0;row<rows;++row)updateCoverageRectangle(heights,stack,samples,row*width,width,y+row,best);
         if(progress)progress("Finding common crop: "+(y+rows)+" / "+height+" rows");
         processEvents();
      }
      if(!best.area)throw new Error("The included channels have no common valid rectangular coverage.");
      best.originalWidth=width;best.originalHeight=height;best.retainedFraction=best.area/(width*height);
      return best;
   }

   function erodeCoverageGrid(grid) {
      const out=new Uint8Array(grid.width*grid.height),w=grid.width,h=grid.height;
      const pad=Math.ceil(0.7072+6/grid.block);
      for(let y=pad;y<h-pad;++y)for(let x=pad;x<w-pad;++x){
         let valid=1;
         for(let dy=-pad;dy<=pad && valid;++dy)for(let dx=-pad;dx<=pad;++dx)if(!grid.data[(y+dy)*w+x+dx]){valid=0;break;}
         out[y*w+x]=valid;
      }
      return {width:w,height:h,block:grid.block,data:out};
   }

   function reducedCoverageAndExactCrop(image,progress) {
      const width=image.width,height=image.height,block=Math.max(1,Math.ceil(Math.max(width,height)/512));
      const gw=Math.ceil(width/block),gh=Math.ceil(height/block),data=new Uint8Array(gw*gh);data.fill(1);
      const heights=new Uint32Array(width),stack=new Int32Array(width),best={area:0};
      for(let y=0;y<height;y+=64){
         const rows=Math.min(64,height-y),samples=readImageSamples(image,new Rect(0,y,width,y+rows),0);
         for(let row=0;row<rows;++row){
            const offset=row*width,gy=Math.floor((y+row)/block);
            updateCoverageRectangle(heights,stack,samples,offset,width,y+row,best);
            for(let x=0;x<width;++x)if(!(samples[offset+x]>0.5))data[gy*gw+Math.floor(x/block)]=0;
         }
         if(progress)progress("Reading common coverage: "+(y+rows)+" / "+height+" rows");processEvents();
      }
      if(!best.area)throw new Error("The included channels have no common valid rectangular coverage.");
      // Partial edge cells are not wholly covered output cells.
      if(width%block)for(let y=0;y<gh;++y)data[y*gw+gw-1]=0;
      if(height%block)for(let x=0;x<gw;++x)data[(gh-1)*gw+x]=0;
      best.originalWidth=width;best.originalHeight=height;best.retainedFraction=best.area/(width*height);
      best.mode="AXIS_ALIGNED";best.angleRadians=0;best.axisAlignedArea=best.area;
      return {grid:{width:gw,height:gh,block:block,data:data},axis:best};
   }

   function rotatedCoverageCandidate(grid,degrees) {
      const angle=degrees*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle),w=grid.width,h=grid.height;
      const rw=Math.ceil(Math.abs(c)*w+Math.abs(s)*h),rh=Math.ceil(Math.abs(s)*w+Math.abs(c)*h);
      const heights=new Uint32Array(rw),stack=new Int32Array(rw),row=new Uint8Array(rw),best={area:0};
      for(let y=0;y<rh;++y){
         const ry=y+0.5-rh/2;
         for(let x=0;x<rw;++x){
            const rx=x+0.5-rw/2,sx=Math.floor(w/2+c*rx-s*ry),sy=Math.floor(h/2+s*rx+c*ry);
            row[x]=sx>=0&&sy>=0&&sx<w&&sy<h?grid.data[sy*w+sx]:0;
         }
         updateCoverageRectangle(heights,stack,row,0,rw,y,best);
      }
      if(!best.area)return null;
      const block=grid.block,rx=best.x0-rw/2,ry=best.y0-rh/2;
      const width=best.width*block,height=best.height*block;
      return {mode:"ROTATED",x0:0,y0:0,x1:width,y1:height,width:width,height:height,area:width*height,
         sourceOriginX:(w/2+c*rx-s*ry)*block,sourceOriginY:(h/2+s*rx+c*ry)*block,
         angleRadians:angle,rotationDegrees:degrees,searchBlockPixels:block};
   }

   function selectRotationCrop(grid,axis,progress) {
      const safe=erodeCoverageGrid(grid);let best=null;
      function test(degrees){
         const candidate=rotatedCoverageCandidate(safe,degrees);
         if(candidate && (!best||candidate.area>best.area))best=candidate;
      }
      for(let degrees=-45;degrees<=45;degrees+=3){test(degrees);if(progress)progress("Searching crop angle: "+degrees+" degrees");processEvents();}
      if(best){const center=best.rotationDegrees;for(let i=-12;i<=12;++i){test(center+i*0.25);processEvents();}}
      // Avoid interpolation for a negligible gain; axis-aligned candidate is exact.
      if(!best||best.area<=axis.area*1.01)return axis;
      best.originalWidth=axis.originalWidth;best.originalHeight=axis.originalHeight;
      best.retainedFraction=best.area/(axis.originalWidth*axis.originalHeight);
      best.axisAlignedArea=axis.area;best.areaGainFraction=best.area/axis.area-1;
      return best;
   }

   function rotationAwareCrop(image,progress) {
      const scan=reducedCoverageAndExactCrop(image,progress);
      return selectRotationCrop(scan.grid,scan.axis,progress);
   }

   function cropSourcePoint(rect,x,y) {
      if(rect.mode!=="ROTATED")return new Point(x+rect.x0,y+rect.y0);
      const c=Math.cos(rect.angleRadians),s=Math.sin(rect.angleRadians);
      return new Point(rect.sourceOriginX+c*x-s*y,rect.sourceOriginY+s*x+c*y);
   }

   function validateCropGeometry(rect,sourceWidth,sourceHeight) {
      if(!rect||!Number.isInteger(rect.width)||!Number.isInteger(rect.height)||rect.width<1||rect.height<1||rect.area!==rect.width*rect.height)throw new Error("Invalid final crop dimensions.");
      if(rect.mode!=="ROTATED"){checkCanvasBounds(rect,sourceWidth,sourceHeight);return;}
      if(!isFinite(rect.angleRadians)||!isFinite(rect.sourceOriginX)||!isFinite(rect.sourceOriginY))throw new Error("Invalid crop rotation.");
      const points=[[0,0],[rect.width,0],[0,rect.height],[rect.width,rect.height]].map(function(p){return cropSourcePoint(rect,p[0],p[1]);});
      const xs=points.map(function(p){return p.x;}),ys=points.map(function(p){return p.y;});
      checkCanvasBounds({x0:Math.min.apply(null,xs),x1:Math.max.apply(null,xs),y0:Math.min.apply(null,ys),y1:Math.max.apply(null,ys)},sourceWidth,sourceHeight);
   }

   function rotatedCropMetadata(source,rect) {
      const c=Math.cos(rect.angleRadians),s=Math.sin(rect.angleRadians);
      const matrix=new Matrix(c,-s,rect.sourceOriginX,s,c,rect.sourceOriginY,0,0,1);
      const target=source.Clone();
      target.width=target.scaledWidth=rect.width;target.height=target.scaledHeight=rect.height;
      target.ref_I_G_linear=source.ref_I_G_linear.mul(matrix);
      target.ref_I_G=target.ref_I_G_linear;target.ref_G_I=target.ref_I_G_linear.inverse();
      const center=source.Convert_I_RD(cropSourcePoint(rect,rect.width/2,rect.height/2));
      target.ra=center.x;target.dec=center.y;target.sourceImageWindow=null;
      return target;
   }

   function normalizedFinishingOptions(options) {
      options=options||{};
      const degree=options.gradientDegree===undefined?1:Number(options.gradientDegree);
      if(!Number.isInteger(degree)||degree<1||degree>4)throw new Error("Gradient model degree must be 1 to 4.");
      return {optimizeCropRotation:options.optimizeCropRotation!==false,gradientMono:options.gradientMono===true,gradientColor:options.gradientColor===true,gradientDegree:degree};
   }

   function configuredGradientCorrection(options) {
      if(typeof GradientCorrection==="undefined")throw new Error("The native GradientCorrection process is unavailable. Install it in PixInsight or disable automatic gradient correction.");
      const correction=new GradientCorrection;
      const settings={automaticConvergence:true,protection:true,useSimplification:true,simplificationDegree:options.gradientDegree,
         generateGradientModel:false,generateSimpleModel:false,generateProtectionMasks:false};
      Object.keys(settings).forEach(function(key){
         if(typeof correction[key]==="undefined")throw new Error("GradientCorrection lacks required parameter: "+key+". Disable automatic correction or update the native process.");
         correction[key]=settings[key];
      });
      return {process:correction,settings:settings};
   }

   function applyFinalGradientCorrection(window,options,label,progress,verifiedKeys) {
      const configured=configuredGradientCorrection(options),view=window.mainView;
      const before=requireAstrometry(window),width=view.image.width,height=view.image.height;
      reportMosaicStep(progress,"GRADIENT/"+label,"GradientCorrection: "+label);
      console.noteln("<end><cbr>GRADIENT CORRECTION "+label+": "+JSON.stringify(configured.settings));
      if(!betaNative(configured.process,betaValue(function(){return configured.process.constructor.name;}),function(){return configured.process.executeOn(view,false);}))throw new Error("GradientCorrection failed for "+label+"; original full-canvas mosaics were kept.");
      if(view.image.width!==width||view.image.height!==height)throw new Error("GradientCorrection changed geometry unexpectedly.");
      // Preserve geometry if the process clears the solution/properties.
      view.beginProcess(UndoFlag_NoSwapFile);
      try{window.keywords=verifiedKeys||exportFITSWCSKeywords(window,before);before.SaveProperties(window);}finally{view.endProcess();}
      window.regenerateAstrometricSolution();
      verifyCroppedAstrometry(before,window,{x0:0,y0:0});
   }

   function exportFITSWCSKeywords(window,metadata) {
      // Read the solved transform directly. Do not depend on UpdateWCSKeywords
      // mutating its array: some shipped implementations do not append new keys.
      const wcs=metadata.GetWCSvalues();
      const oldWCS=/^(RADESYS|EQUINOX|EPOCH|CTYPE[12]|CRVAL[12]|CRPIX[12]|CD[12]_[12]|PC[12]_[12]|PV[12]_[0-9]+|LONPOLE|LATPOLE|CDELT[12]|CROTA[12]|POLYNDEG|REFSPLIN|REFSPLINE)$/i;
      const keywords=window.keywords.filter(function(k){return !oldWCS.test(k.name);}).map(function(k){return new FITSKeyword(k.name,k.value,k.comment);});
      function number(name,value,required){
         if(value===null||value===undefined){if(required)throw new Error("Solved WCS lacks "+name);return;}
         if(!isFinite(Number(value)))throw new Error("Solved WCS has invalid "+name);
         keywords.push(new FITSKeyword(name,Number(value).toPrecision(17),"AstroHog solved image WCS"));
      }
      function string(name,value){
         if(!value)throw new Error("Solved WCS lacks "+name);
         keywords.push(new FITSKeyword(name,"'"+String(value).replace(/^'+|'+$/g,"")+"'","AstroHog solved image WCS"));
      }
      string("RADESYS",metadata.referenceSystem||"ICRS");
      string("CTYPE1",wcs.ctype1);string("CTYPE2",wcs.ctype2);
      [["CRPIX1","crpix1"],["CRPIX2","crpix2"],["CRVAL1","crval1"],["CRVAL2","crval2"],
       ["CD1_1","cd1_1"],["CD1_2","cd1_2"],["CD2_1","cd2_1"],["CD2_2","cd2_2"]].forEach(function(pair){number(pair[0],wcs[pair[1]],true);});
      [["PV1_1","pv1_1"],["PV1_2","pv1_2"],["LONPOLE","lonpole"],["LATPOLE","latpole"]].forEach(function(pair){number(pair[0],wcs[pair[1]],false);});
      return keywords;
   }

   function croppedWCSKeywords(keywords,sourceHeight,rect) {
      let foundX=false,foundY=false;
      const result=[];
      keywords.forEach(function(k){
         const name=String(k.name).toUpperCase();
         if(/^(SIMPLE|BITPIX|NAXIS[0-9]*|EXTEND|BSCALE|BZERO|CHECKSUM|DATASUM)$/.test(name))return;
         let value=k.value;
         if(name==="CRPIX1"||name==="CRPIX2"){
            const number=Number(String(value).replace(/[dD]/,"e"));
            if(!isFinite(number))throw new Error("Invalid WCS reference pixel: "+name);
            value=String(number-(name==="CRPIX1"?rect.x0:sourceHeight-rect.y1));
            if(name==="CRPIX1")foundX=true;else foundY=true;
         }
         result.push(new FITSKeyword(k.name,value,k.comment));
      });
      if(!foundX||!foundY)throw new Error("Standard FITS WCS CRPIX keywords are missing; refusing an unsolved crop.");
      return result;
   }

   function skySeparationArcsec(a,b) {
      let dx=((a.x-b.x+540)%360)-180;
      dx*=Math.cos((a.y+b.y)*Math.PI/360);
      return Math.sqrt(dx*dx+(a.y-b.y)*(a.y-b.y))*3600;
   }

   function restoreNativeAstrometry(window) {
      if(window.hasAstrometricSolution)return requireAstrometry(window);
      const restored=new AstrometricMetadata;
      restored.ExtractMetadata(window);
      if(!restored.projection||!restored.ref_I_G_linear||!(restored.resolution>0))
         throw new Error("Cannot reconstruct astrometry from FITS header: "+window.filePath);
      window.mainView.beginProcess(UndoFlag_NoSwapFile);
      try{restored.SaveProperties(window);}finally{window.mainView.endProcess();}
      window.regenerateAstrometricSolution();
      return requireAstrometry(window);
   }

   function verifyCroppedAstrometry(sourceMetadata,window,rect) {
      const metadata=restoreNativeAstrometry(window),image=window.mainView.image;
      const w=image.width,h=image.height;
      const points=[[0,0],[w,0],[0,h],[w,h],[w/2,h/2]];
      function distance(a,b){
         if(!a||!b||![a.x,a.y,b.x,b.y].every(Number.isFinite))return Infinity;
         return skySeparationArcsec(a,b);
      }
      const errors=points.map(function(p){
         const actual=metadata.Convert_I_RD(new Point(p[0],p[1]));
         const expected=sourceMetadata.Convert_I_RD(cropSourcePoint(rect,p[0],p[1]));
         const mirrored=sourceMetadata.Convert_I_RD(cropSourcePoint(rect,p[0],h-p[1]));
         return [distance(expected,actual),distance(mirrored,actual)];
      });
      if(errors.every(e=>e[0]<=0.05))return;
      const failure=Error("Cropped astrometry mismatch: [direct, reflected] arcsec at four corners and center: "+JSON.stringify(errors)+"; output was not certified.");
      failure.cropGeometryMismatch=true;
      failure.nativeRowReflection=errors.every(e=>e[1]<=0.05);
      throw failure;
   }

   // A fresh keyword-only view can import FITS rows in the opposite order
   // before the on-disk FITS verifier ever gets a chance to run.
   function verifyAxisCrop(source,window,rect){
      try{verifyCroppedAstrometry(source,window,rect);return;}
      catch(error){
         if(!error.cropGeometryMismatch||rect.mode==="ROTATED")throw error;
         console.warningln((error.nativeRowReflection?"Confirmed FITS row reflection before save: ":"Keyword WCS mismatch before save: ")+error+" Retrying from native canvas geometry; pixels unchanged.");
      }
      const target=rotatedCropMetadata(source,{mode:"ROTATED",angleRadians:0,
         sourceOriginX:rect.x0,sourceOriginY:rect.y0,width:rect.width,height:rect.height});
      window.mainView.beginProcess(UndoFlag_NoSwapFile);
      try{target.SaveProperties(window);}finally{window.mainView.endProcess();}
      window.regenerateAstrometricSolution();
      verifyCroppedAstrometry(source,window,rect);
      console.noteln("Native crop WCS recovered and verified at all five points.");
   }

   // Compose the solved source FITS transform with the crop. Image coordinates
   // increase downwards; FITS Y increases upwards. Reference pixels are 1-based.
   function rotatedFitsCards(k,h,r) {
      const c=Math.cos(r.angleRadians),s=Math.sin(r.angleRadians);
      const x=k.CRPIX1-.5-r.sourceOriginX, y=h+.5-k.CRPIX2-r.sourceOriginY;
      return {CRPIX1:c*x+s*y+.5, CRPIX2:r.height+.5+s*x-c*y,
         CD1_1:k.CD1_1*c-k.CD1_2*s,CD1_2:k.CD1_1*s+k.CD1_2*c,
         CD2_1:k.CD2_1*c-k.CD2_2*s,CD2_2:k.CD2_1*s+k.CD2_2*c};
   }
   function cropFitsHeader(source,metadata,rect){
      const keys=cleanProductKeywords(source,metadata),k={};
      keys.forEach(t=>{k[t.name]=Number(t.value);});
      const v=rotatedFitsCards(k,source.mainView.image.height,rect);
      return keys.map(t=>Object.prototype.hasOwnProperty.call(v,t.name)?new FITSKeyword(t.name,v[t.name].toPrecision(17),"Rotated mosaic WCS"):t);
   }
   function cleanProductKeywords(source,metadata) {
      const keep=/^(FILTER|OBJECT|TELESCOP|INSTRUME|OBSERVER|DATE-OBS|DATE-END|EXPTIME|EXPOSURE|BUNIT)$/i;
      return exportFITSWCSKeywords({keywords:source.keywords.filter(function(k){return keep.test(k.name);})},metadata);
   }

   function publishCheckedFITS(temp,path) {
      const backup=path+".astrohog-previous";
      if(fileExists(backup))throw new Error("Prior FITS replacement interrupted. Inspect "+backup+" before replacing "+path);
      if(fileExists(path))File.move(path,backup);
      try{File.move(temp,path);}catch(e){if(!fileExists(path)&&fileExists(backup))File.move(backup,path);throw e;}
      if(fileExists(backup))File.remove(backup);
   }

   // Retry from bytes already serialized, not from a reopened ImageWindow
   // whose native solution can regenerate the same WCS on the next saveAs.
   function flipSerializedFits(src,dst,height){
      const input=new File,output=new File,seen={},changes=[],cards=[];let reading=false,writing=false;
      try{
         input.openForReading(src);reading=true;const size=input.size;
         let length=0,end=false;
         while(!end){
            if(length+2880>size||length>=4*1024*1024)throw Error("Invalid primary FITS header: "+src);
            const block=input.read(DataType_ByteArray,2880).toString();
            if(block.length!==2880)throw Error("Incomplete/non-ASCII FITS header block");
            length+=2880;
            for(let pos=0;pos<2880;pos+=80){
               let card=block.substr(pos,80);const name=card.substr(0,8).trim();
               if(!cards.length&&name!=="SIMPLE")throw Error("Expected primary FITS header");
               if(!end&&name==="END")end=true;
               if(!end&&["CRPIX2","CD1_2","CD2_2","NAXIS2"].indexOf(name)>=0){
                  if(seen[name]||card.substr(8,2)!=="= ")throw Error("Duplicate or malformed "+name);
                  seen[name]=true;
                  const raw=card.substr(10).split("/")[0].trim(),value=Number(raw.replace(/[dD]/,"E"));
                  if(!raw||!isFinite(value))throw Error("Invalid "+name);
                  if(name==="NAXIS2"){if(value!==height)throw Error("FITS height changed");}
                  else{
                     const next=name==="CRPIX2"?height+1-value:-value;
                     changes.push([name,value,next]);
                     card=(card.substr(0,10)+next.toExponential(16).replace("e","E")+" / AstroHog row convention"+Array(81).join(" ")).slice(0,80);
                  }
               }else if(!end&&name==="CHECKSUM")card=("COMMENT AstroHog updated primary WCS; original HDU checksum removed"+Array(81).join(" ")).slice(0,80);
               cards.push(card);
            }
         }
         if(changes.length!==3||!seen.NAXIS2)throw Error("Incomplete linear FITS WCS; no repair attempted");
         output.createForWriting(dst);writing=true;output.outText(cards.join(""));
         let remaining=size-length;
         while(remaining>0){const n=Math.min(4*1024*1024,remaining),buf=input.read(DataType_ByteArray,n);
            if(buf.length!==n)throw Error("Incomplete FITS payload");output.write(buf);remaining-=n;processEvents();}
         if(output.size!==size)throw Error("FITS copy size differs");
         console.noteln("Serialized FITS WCS repair: "+JSON.stringify(changes));
      }finally{if(reading)input.close();if(writing)output.close();}
   }

   function writeSolvedFITS(window,outputPath,verifiedKeys) {
      const reference=requireAstrometry(window),image=window.mainView.image;
      const w=image.width,h=image.height,n=image.numberOfChannels;
      const coords=[[.5,.5],[w-.5,.5],[.5,h-.5],[w-.5,h-.5],[w/2,h/2]];
      function sky(m,x,y){const v=m.Convert_I_RD(new Point(x,y));
         if(!v||!isFinite(v.x)||!isFinite(v.y))throw Error("Invalid WCS test point: "+x+","+y);return new Point(v.x,v.y);}
      const expected=coords.map(p=>sky(reference,p[0],p[1])),reflected=coords.map(p=>sky(reference,p[0],h-p[1]));
      const samplePoints=[[.19,.27],[.48,.51],[.77,.69]];
      function samples(im){let a=[];samplePoints.forEach(p=>{let x=Math.floor(w*p[0]),y=Math.floor(h*p[1]);
         for(let c=0;c<n;++c)a.push(readImageSamples(im,new Rect(x,y,x+1,y+1),c)[0]);});return a;}
      const pixels=samples(image),stem=outputPath+".astrohog-"+Date.now(),owned=[];
      let keys=verifiedKeys||exportFITSWCSKeywords(window,reference),current=window,opened=[];
      try{for(let pass=0;pass<2;++pass){
         const tmp=stem+"-"+pass+".fits";if(fileExists(tmp))throw Error("Temporary FITS exists: "+tmp);
         owned.push(tmp);if(pass===1){flipSerializedFits(owned[0],tmp,h);}else{current.mainView.beginProcess(UndoFlag_NoSwapFile);
         try{current.keywords=keys;}finally{current.mainView.endProcess();}
         if(!current.saveAs(tmp,false,false,true,false))throw Error("Cannot write "+tmp);
         current.forceClose();opened=[];}
         opened=ImageWindow.open(tmp);if(!opened||opened.length!==1)throw Error("Cannot reopen "+tmp);
         current=opened[0];const im=current.mainView.image;
         if(im.width!==w||im.height!==h||im.numberOfChannels!==n)throw Error("FITS dimensions/channels changed: "+tmp);
         const read=samples(im);
         if(read.some((v,i)=>v!==pixels[i]&&!(isNaN(v)&&isNaN(pixels[i]))))throw Error("FITS sample values changed across save/reopen: "+tmp);
         const m=restoreNativeAstrometry(current),actual=coords.map(p=>sky(m,p[0],p[1]));
         const residual=actual.map((v,i)=>skySeparationArcsec(expected[i],v)),mirror=actual.map((v,i)=>skySeparationArcsec(reflected[i],v));
         if(residual.every(v=>v<=.05)){
            current.forceClose();opened=[];publishCheckedFITS(tmp,outputPath);
            console.noteln("FITS ROUND TRIP VERIFIED: "+outputPath+"; max error "+Math.max.apply(null,residual)+" arcsec");return;
         }
         if(pass===0&&mirror.every(v=>v<=.05)){
            console.warningln("FITS row reflection confirmed at all five points; retrying WCS header only: "+outputPath);
            current.forceClose();opened=[];continue;
         }
         const failure=Error("FITS WCS verification failed: "+outputPath+"; residuals arcsec "+JSON.stringify(residual)+"; mirrored "+JSON.stringify(mirror));
         failure.confirmedFitsReflection=pass===1&&mirror.every(v=>v<=.05);throw failure;
      }}finally{(opened||[]).forEach(win=>{if(!win.isNull)win.forceClose();});owned.forEach(path=>{if(fileExists(path))File.remove(path);});}
   }

   function preflightFITSWCS(canvas,projectDirectory) {
      // Exercise the real keyword->native-solution path before expensive
      // mosaic reprojection/accumulation, including native FITS disk round trip.
      const width=Math.min(32,canvas.specification.width),height=Math.min(32,canvas.specification.height);
      const rect={x0:0,y0:0,x1:width,y1:height,width:width,height:height};
      const keys=exportFITSWCSKeywords({keywords:[]},canvas.metadata);
      const directory=projectOutputPath(projectDirectory,"mosaic");ensureDirectory(directory);
      const temporary=directory+"/astrohog-wcs-preflight-"+(new Date()).getTime()+".fits";
      if(fileExists(temporary))throw new Error("Preflight temporary path already exists.");
      let probe=null;
      try {
         probe=new ImageWindow(width,height,1,32,true,false,uniqueViewId("AH_WCS_PREFLIGHT"));
         probe.mainView.beginProcess(UndoFlag_NoSwapFile);
         try{probe.keywords=croppedWCSKeywords(keys,canvas.specification.height,rect);}finally{probe.mainView.endProcess();}
         verifyAxisCrop(canvas.metadata,probe,rect);
         writeSolvedFITS(probe,temporary);
         console.noteln("<end><cbr>FITS WCS PREFLIGHT PASSED: native coordinates and FITS save/reopen verified.");
      }finally{
         if(probe&&!probe.isNull)probe.forceClose();
         if(fileExists(temporary))try{File.remove(temporary);}catch(error){console.warningln("<end><cbr>Could not remove small preflight file: "+temporary+": "+error);}
      }
   }

   function saveCroppedChannel(input,output,filter,rect,canvas,options,progress) {
      resourceGuardAllocation("saveCroppedChannel",resourceGeometry([input]).imageBytes*2+256*1024*1024);
      options=normalizedFinishingOptions(options);
      let sources=[],crop=null;
      try {
         sources=ImageWindow.open(resolveInputPath(input));
         if(!sources||sources.length!==1)throw new Error("Cannot open source master: "+input);
         const source=sources[0],image=source.mainView.image,metadata=requireAstrometry(source);
         validateCropGeometry(rect,image.width,image.height);
         if(rect.mode==="ROTATED"){
            const target=rotatedCropMetadata(metadata,rect);
            const warp=new ImageReprojection(canvas.interpolation,canvas.clamping,"_finished");
            crop=betaNative(warp,"ImageReprojection",function(){return warp.reprojectedImage(target,source,new Point(-0.5));});
            if(!crop||crop.isNull||crop.mainView.image.width!==rect.width||crop.mainView.image.height!==rect.height)throw new Error("Rotated crop reprojection dimensions differ.");
            // Native geometry is the authority for the pixels produced by
            // ImageReprojection. Check the portable header separately on disk.
            const keys=cropFitsHeader(source,metadata,rect);
            crop.mainView.beginProcess(UndoFlag_NoSwapFile);
            try{crop.keywords=keys;target.SaveProperties(crop);}finally{crop.mainView.endProcess();}
            crop.regenerateAstrometricSolution();
            verifyCroppedAstrometry(metadata,crop,rect);
            source.forceClose();
            if(options.gradientMono)applyFinalGradientCorrection(crop,options,filter,progress,keys);
            writeSolvedFITS(crop,output,keys);return;
         }
         const keywords=exportFITSWCSKeywords(source,metadata);
         crop=new ImageWindow(rect.width,rect.height,1,32,true,false,uniqueViewId("AH_CROPPED_"+safeKey(filter)));
         crop.mainView.beginProcess(UndoFlag_NoSwapFile);
         try {
            for(let y=0;y<rect.height;y+=128){
               const rows=Math.min(128,rect.height-y);
               const samples=readImageSamples(image,new Rect(rect.x0,rect.y0+y,rect.x1,rect.y0+y+rows),0);
               crop.mainView.image.setSamples(samples,new Rect(0,y,rect.width,y+rows),0);processEvents();
            }
            crop.keywords=croppedWCSKeywords(keywords,image.height,rect);
         }finally{crop.mainView.endProcess();}
         verifyAxisCrop(metadata,crop,rect);
         source.forceClose();
         if(options.gradientMono)applyFinalGradientCorrection(crop,options,filter,progress);
         writeSolvedFITS(crop,output);
      }finally{
         if(crop&&!crop.isNull)crop.forceClose();
         (sources||[]).forEach(function(w){if(!w.isNull)w.forceClose();});
      }
   }

   function outputPlan(filters) {
      const supported=["R","G","B","SII","HA","OIII"], selected=filters.map(function(f){return String(f).toUpperCase();});
      if(!selected.length)throw new Error("Include at least one supported filter.");
      selected.forEach(function(f){if(supported.indexOf(f)<0)throw new Error("Unsupported filter: "+f+". Supported: "+supported.join(", "));});
      const mono=supported.filter(function(f){return selected.indexOf(f)>=0;});
      const colors=finalColorMappings().filter(function(m){return m.channels.every(function(f){return mono.indexOf(f)>=0;});});
      return {mono:mono,colors:colors,all:mono.concat(colors.map(function(m){return m.filter;}))};
   }
   function finalColorMappings() {
      return [{filter:"RGB",channels:["R","G","B"]},{filter:"SHO",channels:["SII","HA","OIII"]},{filter:"HOO",channels:["HA","OIII","OIII"]}];
   }

   // Use the verified primary FITS header, not ImageWindow.keywords:
   // the latter can omit WCS cards after PixInsight imports the native solution.
   function compositeHeader(path,mapping){
      const file=new File, keys=[], seen={};
      const required=["CTYPE1","CTYPE2","CRPIX1","CRPIX2","CRVAL1","CRVAL2","CD1_1","CD1_2","CD2_1","CD2_2"];
      file.openForReading(path);
      try{
         for(let off=0;off+2880<=file.size&&off<4*1024*1024;off+=2880){
            const block=file.read(DataType_ByteArray,2880).toString();
            if(block.length!==2880)throw Error("Incomplete FITS header: "+path);
            for(let i=0;i<2880;i+=80){
               const card=block.substr(i,80),name=card.substr(0,8).trim();
               if(off===0&&i===0&&name!=="SIMPLE")throw Error("Expected primary FITS header: "+path);
               if(name==="END"){
                  const missing=required.filter(n=>!seen[n]);if(missing.length)throw Error("Source mono FITS lacks "+missing.join(", ")+": "+path);
                  keys.push(new FITSKeyword("FILTER","'"+mapping.filter+"'","Channels: "+mapping.channels.join(",")));
                  return keys;
               }
               if(!/^(RADESYS|EQUINOX|CTYPE[12]|CRVAL[12]|CRPIX[12]|CD[12]_[12]|CUNIT[12]|PV[12]_[0-9]+|LONPOLE|LATPOLE)$/.test(name))continue;
               if(seen[name]||card.substr(8,2)!=="= ")throw Error("Malformed or duplicate WCS card "+name+": "+path);
               const val=card.substr(10).split("/")[0].trim();
               if(!val||(!/^(CTYPE[12]|RADESYS|CUNIT[12])$/.test(name)&&!isFinite(Number(val.replace(/[dD]/,"E")))))throw Error("Invalid WCS card "+name+": "+path);
               seen[name]=true;keys.push(new FITSKeyword(name,val,"Verified mono FITS WCS"));
            }
         }
         throw Error("Missing FITS header terminator: "+path);
      }finally{file.close();}
   }

   // Finishing uses one native work unit at a time. Keep a system reserve,
   // but do not apply the larger multi-worker preprocessing reserve here.
   function finishingMemoryPlan(kind,bytes,snapshot) {
      const G=1024**3,s=snapshot||resourceSnapshot();
      const reserve=Math.max(2*G,Math.min(4*G,(s.totalBytes||0)*.10));
      const transient=Math.max(.5*G,(s.availableBytes||0)*.05);
      const budget=s.availableBytes===null?null:Math.max(0,s.availableBytes-reserve-transient);
      return {kind:kind,totalBytes:s.totalBytes,availableBytes:s.availableBytes,reserveBytes:reserve,
         volatileHeadroomBytes:transient,workingBudgetBytes:budget,estimatedMinimumBytes:bytes,workers:1,
         sufficient:budget!==null&&budget>=bytes,note:"Serial finishing; unknown telemetry uses the safer path."};
   }

   function finishingMemoryReady(kind,bytes,wait) {
      let p=finishingMemoryPlan(kind,bytes);
      if(wait&&!p.sufficient&&p.workingBudgetBytes!==null&&bytes-p.workingBudgetBytes<=1024**3){
         console.noteln(kind+": waiting briefly for working memory before selecting the safe path.");
         resourceRest(2500);p=finishingMemoryPlan(kind,bytes);
      }
      if(betaCancelRequested)throw Error("User canceled finishing.");
      if(p.sufficient)resourceDecision(p);
      else{
         if(betaRun){if(!betaRun.resourceDecisions)betaRun.resourceDecisions=[];p.sampledAt=Date.now();p.stage=betaRun.currentOperation&&betaRun.currentOperation.stage;betaRun.resourceDecisions.push(p);}
         console.warningln(kind+": native path deferred; needs "+(bytes/1024**3).toFixed(2)+
            " GiB, work budget "+(p.workingBudgetBytes===null?"unknown":(p.workingBudgetBytes/1024**3).toFixed(2)+" GiB")+".");
         checkpointRunLog(true);
      }
      return p.sufficient;
   }

   const COLOR_FITS_WCS=/^(WCSAXES|RADESYS|EQUINOX|CTYPE[12]|CRVAL[12]|CRPIX[12]|CD[12]_[12]|CUNIT[12]|PV[12]_[0-9]+|LONPOLE|LATPOLE)$/;
   const COLOR_FITS_REQUIRED=["CTYPE1","CTYPE2","CRPIX1","CRPIX2","CRVAL1","CRVAL2","CD1_1","CD1_2","CD2_1","CD2_2"];

   // Reads only header blocks and leaves the file positioned at its primary
   // image data. Deliberately refuse any layout that needs pixel conversion.
   function colorFitsLayout(file,path,channels) {
      const cards={},values={};let dataOffset=0;
      while(dataOffset+2880<=file.size&&dataOffset<4*1024*1024){
         const block=file.read(DataType_ByteArray,2880).toString();
         if(block.length!==2880||(dataOffset===0&&block.substr(0,8).trim()!=="SIMPLE"))throw Error("Invalid primary FITS header: "+path);
         dataOffset+=2880;
         for(let i=0;i<2880;i+=80){
            const card=block.substr(i,80),key=card.substr(0,8).trim();
            if(key==="END"){
               const width=Number(values.NAXIS1),height=Number(values.NAXIS2),planeBytes=4*width*height;
               const number=function(name,fallback){return values[name]===undefined?fallback:Number(values[name].replace(/[dD]/,"E"));};
               const dataBytes=channels*planeBytes, padded=Math.ceil(dataBytes/2880)*2880;
               if(values.SIMPLE!=="T"||number("BITPIX",0)!==-32||number("NAXIS",0)!==(channels===1?2:3)||
                  (channels===1?values.NAXIS3!==undefined:number("NAXIS3",0)!==channels)||!Number.isSafeInteger(width)||width<1||
                  !Number.isSafeInteger(height)||height<1||!Number.isSafeInteger(dataBytes)||
                  number("BSCALE",1)!==1||number("BZERO",0)!==0||values.GROUPS==="T"||file.size<dataOffset+padded)
                  throw Error("Low-memory combination requires complete, unscaled primary float32 FITS images: "+path);
               COLOR_FITS_REQUIRED.forEach(function(k){
                  if(!values[k]||(!/^CTYPE/.test(k)&&!isFinite(number(k,NaN))))throw Error("Invalid or missing FITS WCS card "+k+": "+path);
               });
               return {width:width,height:height,planeBytes:planeBytes,dataOffset:dataOffset,padded:padded,cards:cards,values:values};
            }
            if(card.substr(8,2)!=="= ")continue;
            if(!COLOR_FITS_WCS.test(key)&&!/^(SIMPLE|BITPIX|NAXIS[123]?|BSCALE|BZERO|GROUPS|ROWORDER|TOPDOWN|COLORSPC|FILTER)$/.test(key))continue;
            if(cards[key])throw Error("Duplicate "+key+" in "+path);
            const raw=card.substr(10).trim(),quoted=raw.match(/^'(?:[^']|'')*'/);
            cards[key]=card;values[key]=quoted?quoted[0]:raw.split("/")[0].trim();
         }
      }
      throw Error("Missing FITS header terminator: "+path);
   }

   function colorFitsSameGrid(a,b,path) {
      if(a.width!==b.width||a.height!==b.height)throw Error("Combination channel dimensions differ: "+path);
      const keys=new Set(Object.keys(a.values).concat(Object.keys(b.values)).filter(k=>COLOR_FITS_WCS.test(k)||k==="ROWORDER"||k==="TOPDOWN"));
      keys.forEach(function(k){
         const v=a.values[k],w=b.values[k];
         if(v===w||k==="WCSAXES"&&(v||"2")===(w||"2"))return;
         if(v!==undefined&&w!==undefined){
            if(v[0]==="'"&&w[0]==="'"&&v.slice(1,-1).trim()===w.slice(1,-1).trim())return;
            const x=Number(v.replace(/[dD]/,"E")),y=Number(w.replace(/[dD]/,"E"));
            const tol=/^CRPIX/.test(k)?1e-5:/^CD[12]_/.test(k)?1e-12:1e-9;
            if(v&&w&&isFinite(x)&&isFinite(y)&&Math.abs(x-y)<=tol)return;
         }
         throw Error("Combination inputs do not share FITS grid card "+k+": "+path);
      });
   }

   function colorFitsCard(key,value) {
      const v=String(value);
      return (key.padEnd(8," ")+"= "+(v[0]==="'"?v:v.padStart(20," "))).padEnd(80," ");
   }

   function writeDiskColorMaster(mapping,byFilter,outputPath,progress) {
      const layouts={},tmp=outputPath+".astrohog-strip-"+Date.now()+".fits";
      const sources=mapping.channels.map(n=>resolveInputPath(byFilter[n].masterPath)),step="COMBINE_"+mapping.filter;
      const chunk=4*1024*1024,out=new File;
      let first=null,opened=false,owned=false;
      try{
         sources.forEach(function(path){
            if(layouts[path])return;
            const input=new File;input.openForReading(path);
            try{const h=colorFitsLayout(input,path,1);if(first)colorFitsSameGrid(first,h,path);else first=h;layouts[path]=h;}finally{input.close();}
         });
         const cards=[colorFitsCard("SIMPLE","T"),colorFitsCard("BITPIX",-32),colorFitsCard("NAXIS",3),
            colorFitsCard("NAXIS1",first.width),colorFitsCard("NAXIS2",first.height),colorFitsCard("NAXIS3",3),
            colorFitsCard("COLORSPC","'RGB'"),colorFitsCard("FILTER","'"+mapping.filter+"'")];
         Object.keys(first.cards).forEach(function(k){
            if(COLOR_FITS_WCS.test(k)||k==="ROWORDER"||k==="TOPDOWN")cards.push(first.cards[k]);
         });
         cards.push("END".padEnd(80," "));
         const header=cards.join("").padEnd(Math.ceil(cards.length/36)*2880," ");
         const bytes=first.planeBytes*3,padding=(2880-bytes%2880)%2880;
         const disk=betaDisk(parentDirectory(outputPath));
         if(disk&&typeof disk.availableBytes==="number"&&disk.availableBytes<header.length+bytes+padding)
            throw Error("Insufficient disk space to save the full-resolution "+mapping.filter+" FITS.");
         if(fileExists(tmp))throw Error("Temporary FITS already exists: "+tmp);
         owned=true;out.createForWriting(tmp);opened=true;out.outText(header);
         // FITS stores whole planes in RGB order. Re-read the OIII plane
         // sequentially for HOO blue rather than retaining it in memory.
         for(let c=0;c<3;++c){
            reportMosaicStep(progress,step,"Writing "+mapping.filter+" plane "+(c+1)+"/3 from disk",c,3);
            const input=new File,path=sources[c];input.openForReading(path);
            try{
               const h=colorFitsLayout(input,path,1);colorFitsSameGrid(layouts[path],h,path);
               let remaining=first.planeBytes;
               while(remaining){
                  if(betaCancelRequested)throw Error("User canceled streaming color combination.");
                  const n=Math.min(chunk,remaining),buf=input.read(DataType_ByteArray,n);
                  if(buf.length!==n)throw Error("Short FITS pixel read: "+path);
                  out.write(buf);remaining-=n;processEvents();
               }
               // FITS image padding is zero-filled. The final monochrome
               // plane's padding provides bytes of the native File.read type,
               // and the RGB padding never exceeds three times that length.
               if(c===2&&padding){
                  const extra=h.padded-h.planeBytes;
                  if(extra<1)throw Error("Missing FITS data padding.");
                  for(let left=padding;left>0;){
                     const n=Math.min(extra,left),zeros=input.read(DataType_ByteArray,n);
                     if(zeros.length!==n)throw Error("Incomplete FITS data padding: "+path);
                     out.write(zeros);left-=n;
                     if(left>0)input.seek(h.dataOffset+h.planeBytes,SeekMode.FromBegin);
                  }
               }
            }finally{input.close();}
         }
         if(betaCancelRequested)throw Error("User canceled streaming color combination.");
         opened=false;out.close();
         const check=new File;check.openForReading(tmp);
         try{
            const h=colorFitsLayout(check,tmp,3);
            if(check.size!==header.length+bytes+padding)throw Error("Invalid streamed FITS file length.");
            const keys=Object.keys(first.cards).filter(k=>COLOR_FITS_WCS.test(k)||k==="ROWORDER"||k==="TOPDOWN");
            if(keys.some(k=>h.cards[k]!==first.cards[k])||h.values.COLORSPC!=="'RGB'"||h.values.FILTER!=="'"+mapping.filter+"'")
               throw Error("Streamed FITS did not preserve its serialized WCS/color metadata.");
            colorFitsSameGrid(first,h,tmp);
         }finally{check.close();}
         const native=betaHeader(tmp);
         if(native.width!==first.width||native.height!==first.height||native.channels!==3)
            throw Error("PixInsight does not recognize streamed FITS as a single RGB image.");
         publishCheckedFITS(tmp,outputPath);
         console.noteln("LOW-MEMORY COLOR "+mapping.filter+": copied RGB float32 planes in up to 4 MiB blocks; WCS cards preserved.");
         return {filter:mapping.filter,masterPath:outputPath,channels:mapping.channels,method:"FITS_PLANAR_STREAM",width:first.width,height:first.height,reused:false};
      }finally{if(opened)out.close();if(owned&&fileExists(tmp))File.remove(tmp);}
   }

   function finishColorGradient(master,options,progress) {
      if(!options.gradientColor){master.gradientState="DISABLED";return master;}
      const pixels=master.width*master.height*12,label=master.filter,input=master.masterPath;
      let windows=[],why="",state="DEFERRED";
      const start=resourceConsole().length;
      try{
         if(finishingMemoryReady("Color GradientCorrection "+label,Math.max(256*1024*1024,pixels*4+256*1024*1024),false)){
            const keys=compositeHeader(input,{filter:label,channels:master.channels});
            windows=ImageWindow.open(input);
            if(!windows||windows.length!==1)throw Error("Cannot open saved color master: "+input);
            restoreNativeAstrometry(windows[0]);
            applyFinalGradientCorrection(windows[0],options,label,progress,keys);
            writeSolvedFITS(windows[0],input,keys);
            master.gradientState="APPLIED";delete master.gradientWarning;return master;
         }
         why="available RAM was below the GradientCorrection budget";
      }catch(e){
         let log=resourceConsole().slice(start);
         resourceCheckNativeCancel(e,log);
         state=resourceIsOOM(e,log)||e.astroHogResourceFailure?"DEFERRED":"FAILED";
         why=String(e);
      }finally{(windows||[]).forEach(function(w){if(!w.isNull)w.forceClose();});}
      master.gradientState=state;master.gradientWarning=why;
      if(betaRun){if(!betaRun.finishingWarnings)betaRun.finishingWarnings=[];betaRun.finishingWarnings.push({filter:label,operation:"GradientCorrection",state:state,reason:why,path:input});}
      console.warningln(label+" color GradientCorrection "+state.toLowerCase()+": "+why+". The uncorrected FITS is saved; a rerun can retry this step.");
      reportMosaicStep(progress,"GRADIENT/"+label,"Uncorrected "+label+" saved; optional correction "+state.toLowerCase());
      checkpointRunLog(true);
      return master;
   }

   function createFullColorMaster(mapping,byFilter,outputPath,options,progress) {
      const bytes=resourceGeometry([byFilter[mapping.channels[0]].masterPath]).imageBytes*(new Set(mapping.channels).size+3)+256*1024*1024;
      let master=null;
      if(finishingMemoryReady("ChannelCombination",bytes,true)){
         const start=resourceConsole().length;
         try{master=createNativeColorMaster(mapping,byFilter,outputPath);}
         catch(e){
            const log=resourceConsole().slice(start);
            resourceCheckNativeCancel(e,log);
            if(!e.astroHogResourceFailure&&!resourceIsOOM(e,log))throw e;
            console.warningln("Native "+mapping.filter+" combination could not allocate memory; using disk streaming.");
            checkpointRunLog(true);
         }
      }
      if(!master)master=writeDiskColorMaster(mapping,byFilter,outputPath,progress);
      return finishColorGradient(master,options,progress);
   }

   function createNativeColorMaster(mapping,byFilter,outputPath) {
      const sources={};let color=null,created=[];
      try {
         mapping.channels.forEach(function(name){
            if(sources[name])return;
            const opened=ImageWindow.open(resolveInputPath(byFilter[name].masterPath));
            if(!opened||opened.length!==1)throw new Error("Cannot open channel: "+name);
            sources[name]=opened[0];restoreNativeAstrometry(sources[name]);sources[name].mainView.id=uniqueViewId("AH_CC_"+name);
         });
         const first=sources[mapping.channels[0]],width=first.mainView.image.width,height=first.mainView.image.height;
         Object.keys(sources).forEach(function(name){const im=sources[name].mainView.image;if(im.width!==width||im.height!==height)throw new Error("Combination channel dimensions differ.");});
         const colorKeys=compositeHeader(resolveInputPath(byFilter[mapping.channels[0]].masterPath),mapping);
         console.noteln("Verified mono FITS header for "+mapping.filter+": "+colorKeys.map(k=>k.name).join(", "));
         const before=windowIds(),process=new ChannelCombination;
         process.colorSpace=processEnum(ChannelCombination,"RGB");
         process.channels=mapping.channels.map(function(name){return [true,sources[name].mainView.id];});
         try{
            if(!betaNative(process,betaValue(function(){return process.constructor.name;}),function(){return process.executeGlobal();}))throw new Error("ChannelCombination failed: "+mapping.filter);
         }finally{created=newWindows(before);}
         if(created.length!==1)throw new Error("Unexpected ChannelCombination outputs.");
         color=created[0];
         if(color.mainView.image.width!==width||color.mainView.image.height!==height)throw new Error("ChannelCombination changed image size.");
         color.mainView.id=uniqueViewId(masterLightId(mapping.filter));
         color.mainView.beginProcess(UndoFlag_NoSwapFile);
         try {
            color.keywords=colorKeys;requireAstrometry(first).SaveProperties(color);
         }finally{color.mainView.endProcess();}
         color.regenerateAstrometricSolution();
         verifyCroppedAstrometry(requireAstrometry(first),color,{x0:0,y0:0});
         Object.keys(sources).forEach(function(name){sources[name].forceClose();delete sources[name];});
         writeSolvedFITS(color,outputPath,colorKeys);
         return {filter:mapping.filter,masterPath:outputPath,channels:mapping.channels,method:"CHANNEL_COMBINATION",width:width,height:height,reused:false};
      }finally{
         if(color&&!color.isNull)color.forceClose();
         created.forEach(function(w){if(!w.isNull)w.forceClose();});
         Object.keys(sources).forEach(function(name){if(!sources[name].isNull)sources[name].forceClose();});
      }
   }

   function onlyCompositeSettingChanged(oldSignature,newSignature){
      try{
         const a=JSON.parse(oldSignature),b=JSON.parse(newSignature);
         if(a.finishing.gradientColor===b.finishing.gradientColor)return false;
         a.finishing.gradientColor=b.finishing.gradientColor;
         return JSON.stringify(a)===JSON.stringify(b);
      }catch(e){return false;}
   }
   function finishCroppedMasters(filters,projectDirectory,progress,canvas,options) {
      options=normalizedFinishingOptions(options);
      const plan=outputPlan(filters.map(function(f){return f.filter;})),names=plan.mono,byFilter={};
      filters.forEach(function(f){byFilter[String(f.filter).toUpperCase()]=f;});
      const root=projectOutputPath(projectDirectory,"masters"),cachePath=projectOutputPath(projectDirectory,"mosaic/final-products.json");
      ensureDirectory(root);
      const signature=JSON.stringify({recipe:"ROTATION_AWARE_COMMON_CROP_GRADIENT_FITS_B68",finishing:options,canvas:canvas.specification,sources:names.map(function(n){const f=byFilter[n];return {filter:n,source:f.masterPath,coverage:f.coveragePath,weights:f.weights};})});
      const mappings=plan.colors,paths=names.concat(mappings.map(function(m){return m.filter;})).map(function(n){return root+"/"+masterLightId(n)+".fits";});
      let reuseMono=false;
      if(fileExists(cachePath)){
         const saved=readJson(cachePath),r=saved.crop;
         reuseMono=onlyCompositeSettingChanged(saved.sourceSignature,signature)&&paths.slice(0,names.length).every(fileExists);
         if(saved.sourceSignature===signature && r && r.width===r.x1-r.x0 && r.height===r.y1-r.y0 && r.area===r.width*r.height && r.area>0 && paths.every(fileExists) && Array.isArray(saved.colorMasters) && saved.colorMasters.length===mappings.length && saved.colorMasters.every(function(c,i){return c.filter===mappings[i].filter&&c.masterPath===paths[i+names.length];})){
            validateCropGeometry(r,canvas.specification.width,canvas.specification.height);
            names.forEach(function(n,i){const f=byFilter[n];f.uncroppedMasterPath=f.masterPath;f.masterPath=paths[i];f.reused=true;f.crop=r;});
            ["AUTOCROP","CROP_CHANNELS"].concat(mappings.map(function(m){return "COMBINE_"+m.filter;})).forEach(function(s){reportMosaicStep(progress,s,"Reused compatible final FITS products",0,0,true);});
            if(options.gradientMono)names.forEach(function(n){reportMosaicStep(progress,"GRADIENT/"+n,"Reused corrected "+n,0,0,true);});
            const colors=saved.colorMasters.map(function(c){
               c.reused=true;
               if(!options.gradientColor)return c;
               if(c.gradientState==="DEFERRED"||c.gradientState==="FAILED"){
                  finishColorGradient(c,options,progress);
                  if(c.gradientState==="APPLIED")c.reused=false;
               }else reportMosaicStep(progress,"GRADIENT/"+c.filter,"Reused corrected "+c.filter,0,0,true);
               return c;
            });
            if(options.gradientColor&&colors.some(c=>c.gradientState))saveJson(cachePath,{sourceSignature:signature,crop:r,colorMasters:colors});
            return {crop:r,colorMasters:colors};
         }
         // A partial rewrite must not be mistaken for the previous completed set.
         File.remove(cachePath);
      }
      reportMosaicStep(progress,"AUTOCROP","Finding largest rectangle covered by all included channels");
      const geometryPath=projectOutputPath(projectDirectory,"mosaic/common-crop.json");
      const geometrySignature=JSON.stringify({recipe:"ROTATION_AWARE_VALID_SUPPORT_3",optimizeCropRotation:options.optimizeCropRotation,canvas:canvas.specification,sources:names.map(function(n){const f=byFilter[n];return {source:f.masterPath,coverage:f.coveragePath,weights:f.weights};})});
      let rect;
      if(fileExists(geometryPath)){
         const previous=readJson(geometryPath);
         if(previous.geometrySignature===geometrySignature){rect=previous.crop;validateCropGeometry(rect,canvas.specification.width,canvas.specification.height);reportMosaicStep(progress,"AUTOCROP","Reused compatible rotation/crop geometry",0,0,true);}
      }
      if(!rect)reuseMono=false;
      function measureCommonCrop(rotate){let a=[],b=[];try {
         const masks=uniqueSorted(names.map(function(n){return byFilter[n].commonSupportPath;}));
         a=ImageWindow.open(masks[0]);
         if(!a||a.length!==1)throw new Error("Cannot open common support: "+masks[0]);
         const ai=a[0].mainView.image;
         for(let i=1;i<masks.length;++i){
            b=ImageWindow.open(masks[i]);
            if(!b||b.length!==1||ai.width!==b[0].mainView.image.width||ai.height!==b[0].mainView.image.height)throw new Error("Invalid common support: "+masks[i]);
            pixelMathApplyInPlace("iif($T>0.5 && "+b[0].mainView.id+">0.5,1,0)",a[0].mainView);
            b[0].forceClose();b=[];
         }
         const cropProgress=function(detail){reportMosaicStep(progress,"AUTOCROP",detail);};
         return rotate?rotationAwareCrop(ai,cropProgress):maximumCoverageRectangle(ai,cropProgress);
      }finally{(a||[]).concat(b||[]).forEach(function(w){if(!w.isNull)w.forceClose();});}
      }
      if(!rect)rect=measureCommonCrop(options.optimizeCropRotation);
      const sources=names.map(n=>byFilter[n].masterPath);
      const monoCache=projectOutputPath(projectDirectory,"mosaic/final-mono-products.json");
      const monoRecipe=JSON.parse(signature);delete monoRecipe.finishing.gradientColor;
      const monoSignature=JSON.stringify(monoRecipe);
      if(!reuseMono&&fileExists(monoCache)){
         try{
            const memo=readJson(monoCache);
            reuseMono=memo.signature===monoSignature&&JSON.stringify(memo.crop)===JSON.stringify(rect)&&
               paths.slice(0,names.length).every(function(path,i){return fileExists(path)&&memo.files[i]===betaFileBytes(path);});
         }catch(e){console.warningln("Cropped mono checkpoint ignored: "+e);}
      }
      for(let attempt=0;attempt<2;++attempt){try{
      validateCropGeometry(rect,canvas.specification.width,canvas.specification.height);
      saveJson(geometryPath,{recipe:"ROTATION_AWARE_ALL_SIX_VALID_SUPPORT_2",geometrySignature:geometrySignature,finishing:options,crop:rect,channels:names,completedUtc:(new Date()).toISOString()});
      console.noteln("<end><cbr>COMMON ALL-CHANNEL CROP: "+JSON.stringify(rect)+(rect.mode==="ROTATED"?"; one common native reprojection at original pixel scale.":"; native pixels, no resampling."));
      if(!reuseMono&&fileExists(monoCache))File.remove(monoCache);
      names.forEach(function(n,i){
         if(reuseMono){
            const f=byFilter[n];f.uncroppedMasterPath=f.masterPath;f.masterPath=paths[i];f.reused=true;f.crop=rect;
            reportMosaicStep(progress,"CROP_CHANNELS","Reused cropped "+n+" FITS",i,names.length,true);
            if(options.gradientMono)reportMosaicStep(progress,"GRADIENT/"+n,"Reused corrected "+n,0,0,true);
            return;
         }
         reportMosaicStep(progress,"CROP_CHANNELS","Saving cropped "+n+" FITS",i,names.length);
         const f=byFilter[n],source=f.masterPath;saveCroppedChannel(source,paths[i],n,rect,canvas,options,progress);
         f.uncroppedMasterPath=source;f.masterPath=paths[i];f.reused=false;f.crop=rect;
      });
      saveJson(monoCache,{signature:monoSignature,crop:rect,files:paths.slice(0,names.length).map(betaFileBytes)});
      const colors=mappings.map(function(m,i){reportMosaicStep(progress,"COMBINE_"+m.filter,"Combining "+m.filter);return createFullColorMaster(m,byFilter,paths[i+names.length],options,progress);});
      saveJson(cachePath,{sourceSignature:signature,crop:rect,colorMasters:colors});
      return {crop:rect,colorMasters:colors};
      }catch(e){
         if(attempt!==0||rect.mode!=="ROTATED"||!e.confirmedFitsReflection||betaCancelRequested)throw e;
         // Start every output again from the same uncropped inputs. Never
         // combine a successfully rotated channel with an unrotated channel.
         names.forEach((n,i)=>{const f=byFilter[n];f.masterPath=sources[i];delete f.uncroppedMasterPath;delete f.crop;f.reused=false;});
         reuseMono=false;
         console.warningln("Rotated FITS reflection persisted after header repair. Retrying all final masters with one axis-aligned common crop.");
         const rejectedAngle=rect.rotationDegrees,rejectedArea=rect.area;
         rect=measureCommonCrop(false);rect.mode="AXIS_ALIGNED";rect.angleRadians=0;
         rect.fallback={reason:"VERIFIED_FITS_ROW_REFLECTION",rejectedAngleDegrees:rejectedAngle,rejectedArea:rejectedArea,retainedArea:rect.area};
         checkpointRunLog(true);
      }}

   }

   function edgeTaperExpression(workingRect,panelBounds,featherPixels) {
      const x0=Math.max(0,Math.floor(panelBounds.x0)-workingRect.x0),y0=Math.max(0,Math.floor(panelBounds.y0)-workingRect.y0);
      const x1=Math.min(workingRect.width,Math.ceil(panelBounds.x1)-workingRect.x0),y1=Math.min(workingRect.height,Math.ceil(panelBounds.y1)-workingRect.y0);
      const t="min(1,max(0,min(min(x()-"+x0+"+1,"+x1+"-x()),min(y()-"+y0+"+1,"+y1+"-y()))/"+Math.max(1,Math.round(featherPixels))+"))";
      return "iif(x()>="+x0+" && x()<"+x1+" && y()>="+y0+" && y()<"+y1+",("+t+")*("+t+")*(3-2*("+t+")),0)";
   }

   function createRectangularEdgeTaperMask(workingRect,panelBounds,featherPixels,imageId,targetView) {
      // Native parallel evaluation replaces the former full-canvas JS loop.
      return pixelMathCreateGrayImage(edgeTaperExpression(workingRect,panelBounds,featherPixels),
         workingRect.width,workingRect.height,uniqueViewId(imageId),targetView);
   }

   // Capped 3/4 chamfer distance to invalid support or the image exterior.
   // Halo >= radius makes each output stripe independent of stripe boundaries.
   // Original valid support stays positive, so already-written stripes remain
   // valid when they are read as the next stripe's halo.
   function footprintFeatherStripe(samples,width,rows,startY,imageHeight,featherPixels) {
      const radius=Math.max(1,Math.round(featherPixels)),cap=3*radius;
      if(cap>65534)throw new Error('Footprint feather radius is too large.');
      const distance=new Uint16Array(width*rows);
      for(let y=0;y<rows;++y)for(let x=0;x<width;++x){const k=y*width+x;
         distance[k]=samples[k]>0?Math.min(cap,3*(x+1),3*(width-x),3*(startY+y+1),3*(imageHeight-startY-y)):0;}
      for(let y=0;y<rows;++y)for(let x=0;x<width;++x){const k=y*width+x;let d=distance[k];if(!d)continue;
         if(x>0)d=Math.min(d,distance[k-1]+3);
         if(y>0){d=Math.min(d,distance[k-width]+3);if(x>0)d=Math.min(d,distance[k-width-1]+4);if(x+1<width)d=Math.min(d,distance[k-width+1]+4);}
         distance[k]=d;}
      for(let y=rows-1;y>=0;--y)for(let x=width-1;x>=0;--x){const k=y*width+x;let d=distance[k];if(!d)continue;
         if(x+1<width)d=Math.min(d,distance[k+1]+3);
         if(y+1<rows){d=Math.min(d,distance[k+width]+3);if(x>0)d=Math.min(d,distance[k+width-1]+4);if(x+1<width)d=Math.min(d,distance[k+width+1]+4);}
         distance[k]=d;}
      const values=new Float32Array(distance.length);
      for(let k=0;k<distance.length;++k){const t=distance[k]/cap;values[k]=t*t*(3-2*t);}
      return values;
   }

   function featherValidSupport(view,featherPixels,progress) {
      const image=view.image,width=image.width,height=image.height,halo=Math.max(1,Math.round(featherPixels)),stripe=256;
      view.beginProcess(UndoFlag_NoSwapFile);
      try {
         for(let y=0;y<height;y+=stripe){
            const end=Math.min(height,y+stripe),lo=Math.max(0,y-halo),hi=Math.min(height,end+halo);
            const samples=readImageSamples(image,new Rect(0,lo,width,hi),0);
            const feather=footprintFeatherStripe(samples,width,hi-lo,lo,height,featherPixels);
            const output=feather.subarray((y-lo)*width,(end-lo)*width);
            writeImageSamples(image,output,new Rect(0,y,width,end),0);
            if(progress)progress('Feathering valid footprint: '+Math.round(100*end/height)+'%');
            processEvents();
         }
      } finally {view.endProcess();}
   }

   // Coordinates are relative to the filter working image. Read the actual
   // feathered support; geometric bounding boxes do not prove pixel validity.
   function occupiedRows(values,w,h,baseY,box) {
      for(let y=0;y<h;++y){
         let a=0,b=w-1,k=y*w;
         while(a<w && values[k+a]===0)++a;
         if(a===w)continue;
         while(b>a && values[k+b]===0)--b;
         box.x0=Math.min(box.x0,a);box.x1=Math.max(box.x1,b+1);
         box.y0=Math.min(box.y0,baseY+y);box.y1=Math.max(box.y1,baseY+y+1);
      }
   }
   function exactSignalBands(panel,mask,sum,model,origin,notify) {
      const w=mask.image.width,h=mask.image.height,start=Date.now();
      let lastUpdate=0;
      let pixels=0,bands=0,mathMs=0,scanMs=0;
      const weight=pixelMathNumber(model.weight),scale=pixelMathNumber(model.totalScale);
      // Size each band so three float images + transfer buffers remain small.
      let step=Math.max(1,Math.min(resourceState.bandRows||512,Math.floor(4000000/w)));
      for(let y=0;y<h;){
         if(notify&&Date.now()-lastUpdate>=4000){lastUpdate=Date.now();notify(y,h);}
         let committing=false;try{
         step=Math.max(1,Math.min(resourceState.bandRows||512,Math.floor(4000000/w)));
         const snap=resourceSnapshot(),mib=1024*1024;
         if(snap.availableBytes!==null){
            const spare=snap.availableBytes-Math.max(2*1024*mib,(snap.totalBytes||0)*.2)-Math.max(512*mib,snap.availableBytes*.10);
            step=Math.min(step,Math.max(1,Math.floor((spare-8*mib)/(w*40))));
         }
         if(y===0||step===1)resourceGuardAllocation("OIII band",8*mib+Math.min(h-y,step)*w*40);
         if(betaCancelRequested)throw new Error("User canceled OIII accumulation.");
         let end=Math.min(h,y+step),box={x0:w,x1:0,y0:end,y1:y},t=Date.now();
         for(let yy=y;yy<end;yy+=32){
            let hi=Math.min(end,yy+32);
            occupiedRows(readImageSamples(mask.image,new Rect(0,yy,w,hi),0),w,hi-yy,yy,box);
         }
         scanMs+=Date.now()-t;
         if(box.x1<=box.x0){y=end;processEvents();continue;}
         const bw=box.x1-box.x0,bh=box.y1-box.y0,views=[];
         try {
            [panel,mask,sum].forEach(function(source,i){
               const win=new ImageWindow(bw,bh,1,32,true,false,uniqueViewId("AH_BAND_"+i));views.push(win);
               win.mainView.beginProcess(UndoFlag_NoSwapFile);
               try{for(let row=0;row<bh;row+=64){
                  const n=Math.min(64,bh-row),r=new Rect(box.x0,box.y0+row,box.x1,box.y0+row+n);
                  writeImageSamples(win.mainView.image,readImageSamples(source.image,r,0),new Rect(0,row,bw,row+n),0);
               }}finally{win.mainView.endProcess();}
            });
            const at={x0:origin.x0+box.x0,y0:origin.y0+box.y0};
            const expr="$T+(("+views[1].mainView.id+"*"+weight+")*("+views[0].mainView.id+"*"+scale+"+("+panelBackgroundExpression(model,at)+")))";
            t=Date.now();try{pixelMathApplyInPlace(expr,views[2].mainView,true);}catch(e){
               // A native false result has no exception reason; only inspect this operation's tail.
               const log=resourceConsole(),at=log.lastIndexOf("PixelMath: Processing view: "+views[2].mainView.id);
               if(at>=0){const tail=log.slice(at);resourceCheckNativeCancel(e,tail);if(resourceIsOOM(e,tail))throw resourceAllocationError("OIII PixelMath band",e);}
               throw e;
            }mathMs+=Date.now()-t;
            committing=true;sum.beginProcess(UndoFlag_NoSwapFile);
            try{for(let row=0;row<bh;row+=64){
               const n=Math.min(64,bh-row),r=new Rect(box.x0,box.y0+row,box.x1,box.y0+row+n);
               writeImageSamples(sum.image,readImageSamples(views[2].mainView.image,new Rect(0,row,bw,row+n),0),r,0);
            }}finally{sum.endProcess();}
            pixels+=bw*bh;++bands;
         }finally{for(let i=views.length-1;i>=0;--i)views[i].forceClose();}
         y=end;
         }catch(e){
            if(committing||betaCancelRequested||step<=1||!(e.astroHogResourceFailure||resourceIsOOM(e,"")))throw e;
            step=Math.max(1,Math.floor(step/2));resourceState.bandRows=step;
            console.warningln("Retrying uncommitted OIII band at row "+y+" with "+step+" rows: "+e);resourceRest(1000);
         }
         processEvents();
      }
      return {evaluatedPixels:pixels,workingPixels:w*h,bands:bands,signalMs:Date.now()-start,mathMs:mathMs,maskScanMs:scanMs};
   }

   function stripBudget(){
      const s=resourceSnapshot(),G=1024**3;
      return s.availableBytes===null?null:Math.max(0,s.availableBytes-Math.max(2*G,(s.totalBytes||0)*.2)-Math.max(.5*G,s.availableBytes*.1));
   }
   function stripHeight(width,budget,fullBytes){
      const spare=budget===null?256*1024**2:budget-fullBytes-256*1024**2;
      return Math.max(1,Math.min(4096,Math.floor(spare/(width*40))));
   }
   function largestProjectionBytes(paths,canvas) {
      const C=canvas.specification;
      return paths.reduce(function(bytes,path){
         const local=projectionLocalRect(path,C.width,C.height);
         return Math.max(bytes,local.width*local.height*4);
      },0);
   }

   // Fill every scratch row independently, so the next panel cannot inherit
   // pixels from the previous panel. Pixels outside each local file are zero.
   function readProjectionStripe(image,L,r,y,rows,isMask,radius){
      const lo=isMask?Math.max(0,y-radius):y,hi=isMask?Math.min(r.height,y+rows+radius):y+rows;
      const buf=new Float32Array(r.width*(hi-lo));
      const x0=Math.max(r.x0,L.x0),x1=Math.min(r.x1,L.x1);
      const y0=Math.max(r.y0+lo,L.y0),y1=Math.min(r.y0+hi,L.y1);
      if(x1>x0&&y1>y0){
         const src=readImageSamples(image,new Rect(x0-L.x0,y0-L.y0,x1-L.x0,y1-L.y0),0),span=x1-x0;
         for(let j=0;j<y1-y0;++j){
            const row=src.subarray?src.subarray(j*span,(j+1)*span):src.slice(j*span,(j+1)*span);
            buf.set(row,(y0-r.y0-lo+j)*r.width+x0-r.x0);
         }
      }
      if(!isMask)return buf;
      return footprintFeatherStripe(buf,r.width,hi-lo,lo,r.height,radius)
         .subarray((y-lo)*r.width,(y-lo+rows)*r.width);
   }

   function weightedDiskStrips(paths,support,group,models,r,canvas,out,cov,weight,progress){
      const w=r.width,h=r.height,C=canvas.specification,plane=C.width*C.height*4,M=1024**2;
      const radius=FINAL_MOSAIC_FEATHER_PIXELS,files=[],strips=[],prefix=out+".ah-strip-"+Date.now()+"-"+Math.floor(Math.random()*1e8);
      function empty(width,height){return new ImageWindow(width,height,1,32,true,false,uniqueViewId("AH_STRIP"));}
      function openOne(path,fn){
         const wins=ImageWindow.open(resolveInputPath(path));
         try{if(!wins||wins.length!==1)throw Error("Expected one image: "+path);fn(wins[0].mainView.image);}
         finally{(wins||[]).forEach(function(win){win.forceClose();});}
      }
      function save(win,path){if(!win.saveAs(path,false,false,true,false))throw Error("Could not write "+path);}
      function check(){processEvents();if(betaCancelRequested)throw Error("User canceled mosaic strip processing.");}
      const localRects=paths.map(p=>projectionLocalRect(p,C.width,C.height));
      const supportRects=support.map(p=>projectionLocalRect(p,C.width,C.height));
      const localPlane=largestProjectionBytes(paths.concat(support),canvas);
      console.noteln("Panel-local strip accumulation: largest decoded input "+(localPlane/M).toFixed(0)+" MiB.");
      try{
         for(let y=0;y<h;){
            check();const rows=Math.min(h-y,stripHeight(w,stripBudget(),localPlane)),wins=[];
            resourceGuardAllocation("Mosaic strip and projected input",localPlane+256*M+w*rows*40,true);
            function local(){const v=empty(w,rows);wins.push(v);return v;}
            try{
               const sum=local(),den=local(),signal=local(),mask=local();
               for(let i=0;i<paths.length;++i){
                  const li=localRects[i],si=supportRects[i];
                  if(si.y1<=r.y0+y||si.y0>=r.y0+y+rows||si.x1<=r.x0||si.x0>=r.x1)continue;
                  reportMosaicStep(progress,group[0].filter+"/ACCUMULATE","Rows "+(y+1)+"–"+(y+rows)+" / "+h+": "+group[i].jobId,i,paths.length);
                  function read(path,target,isMask,L){
                     openOne(path,function(img){
                        if(img.width!==L.width||img.height!==L.height)throw Error("Projection geometry changed: "+path);
                        target.mainView.beginProcess(UndoFlag_NoSwapFile);
                        try{for(let j=0;j<rows;j+=64){
                           check();const n=Math.min(64,rows-j);
                           const v=readProjectionStripe(img,L,r,y+j,n,isMask,radius);
                           writeImageSamples(target.mainView.image,v,new Rect(0,j,w,j+n),0);
                        }}finally{target.mainView.endProcess();}
                     });
                  }
                  read(paths[i],signal,false,li);read(support[i],mask,true,si);
                  const m=models[i],ew="("+mask.mainView.id+"*"+pixelMathNumber(m.weight)+")",
                     bg=panelBackgroundExpression(m,{x0:r.x0,y0:r.y0+y});
                  pixelMathApplyInPlace("$T+("+ew+"*("+signal.mainView.id+"*"+pixelMathNumber(m.totalScale)+"+("+bg+")))",sum.mainView,true);
                  pixelMathApplyInPlace("$T+"+ew,den.mainView,true);
               }
               pixelMathApplyInPlace("iif("+den.mainView.id+">0,$T/"+den.mainView.id+",0)",sum.mainView,true);
               const st={y:y,rows:rows,s:prefix+"-"+y+"-s.xisf",d:prefix+"-"+y+"-d.xisf"};
               files.push(st.s,st.d);save(sum,st.s);save(den,st.d);strips.push(st);
            }finally{wins.forEach(function(win){win.forceClose();});}
            y+=rows;console.noteln(group[0].filter+" accumulated "+y+" / "+h+" rows");checkpointRunLog();
         }
         reportMosaicStep(progress,group[0].filter+"/SAVE","Assembling full-resolution products from strips");
         [out,weight,cov].forEach(function(path,index){
            if(!path)return;
            resourceGuardAllocation("Assemble one mosaic product",plane+Math.max.apply(null,strips.map(function(st){return st.rows;}))*w*4+128*M,true);
            const dest=empty(C.width,C.height);
            try{dest.mainView.beginProcess(UndoFlag_NoSwapFile);
               try{strips.forEach(function(st){openOne(index===0?st.s:st.d,function(img){
                  for(let j=0;j<st.rows;j+=64){check();const n=Math.min(64,st.rows-j),v=readImageSamples(img,new Rect(0,j,w,j+n),0);
                     if(index===2)for(let k=0;k<v.length;++k)v[k]=v[k]>0?1:0;
                     writeImageSamples(dest.mainView.image,v,new Rect(r.x0,r.y0+st.y+j,r.x1,r.y0+st.y+j+n),0);
                  }
               });});}finally{dest.mainView.endProcess();}
               applyCanvasMetadataToWindow(dest,canvas);if(!index)assignMasterLightId(dest,group[0].filter);save(dest,path);
            }finally{dest.forceClose();}
         });
      }finally{files.forEach(function(p){try{if(fileExists(p))File.remove(p);}catch(e){console.warningln("Could not remove temporary strip: "+p);}});}
   }

   function isolatedPanelIndices(count,edges){
      if(count<3)return [];
      const d=disjointSet(count),degree=new Array(count).fill(0);
      edges.forEach(e=>{d.unite(e.i,e.j);degree[e.i]++;degree[e.j]++;});
      const joined=degree.map((v,i)=>v?i:-1).filter(i=>i>=0);
      if(joined.length<2||joined.some(i=>d.find(i)!==d.find(joined[0])))return [];
      return degree.map((v,i)=>v?-1:i).filter(i=>i>=0);
   }
   function estimateIsolatedCoverage(group,removed){
      const corners=[];
      // Use the solved sky quadrilaterals rather than the axis-aligned projected bounds.
      group.forEach(function(p){
         let w=[];
         try{
            w=ImageWindow.open(p.solvedPath);
            if(w.length!==1)throw Error("No solved image for "+p.jobId);
            const md=requireAstrometry(w[0]),im=w[0].mainView.image;
            corners.push([[0,0],[im.width,0],[im.width,im.height],[0,im.height]].map(function(pt){
               const sky=md.Convert_I_RD(new Point(pt[0],pt[1]));
               if(!sky||!Number.isFinite(sky.x)||!Number.isFinite(sky.y))throw Error("Invalid solved footprint");
               return [sky.x,sky.y];
            }));
         }finally{(w||[]).forEach(x=>x.forceClose());}
         if(betaCancelRequested)throw Error("User canceled coverage estimation.");
      });
      const origin=corners[0][0],p=corners.map(c=>c.map(x=>framingPlane(origin,x)));
      if(p.some(q=>q.some(x=>!x||!x.every(Number.isFinite))))throw Error("Footprints outside coverage projection.");
      const bounds=[].concat.apply([],p);
      const minX=Math.min(...bounds.map(x=>x[0])),maxX=Math.max(...bounds.map(x=>x[0]));
      const minY=Math.min(...bounds.map(x=>x[1])),maxY=Math.max(...bounds.map(x=>x[1]));
      const g=framingCoverage(p.map((q,i)=>({p:q,t:{filter:removed.indexOf(i)>=0?"OMITTED":"KEPT"}})),["KEPT","OMITTED"],minX,maxX,minY,maxY,420);
      if(!g.cells.length)throw Error("No coverage could be estimated.");
      const lost=g.cells.length-g.count[0];
      return {estimatedLostPercent:100*lost/g.cells.length,estimate:"solved panel corner footprints; excludes crop and small uncovered areas"};
   }

   function* saveFinalWeightedMosaic(projectedPaths, group, outputPath, coveragePath, weightPath, canvas,
      noiseCache, progress, supportPaths, approveOmission) {
      const workingRect = filterWorkingRect(group, canvas);
      const fullPixels = canvas.specification.width * canvas.specification.height;
      const workingPixels = workingRect.width * workingRect.height;
      const featherPixels = FINAL_MOSAIC_FEATHER_PIXELS;
      console.noteln("<end><cbr>Final working ROI: " + workingRect.width + " x " + workingRect.height +
         " at [" + workingRect.x0 + "," + workingRect.y0 + "]; " +
         (100 * workingPixels / fullPixels).toFixed(1) + "% of global canvas pixels.");
      console.noteln("<end><cbr>Valid-footprint distance tapering enabled with an approximately " + featherPixels + " pixel feather width.");

      const referenceExposureSeconds = chooseReferenceExposureSeconds(group);
      reportMosaicStep(progress,group[0].filter+"/MATCH","Matching stellar scales and residual backgrounds");
      const matchStarted=Date.now();
      let overlapModel;
      try{overlapModel=estimateOverlapNormalization(projectedPaths, group, canvas, referenceExposureSeconds, progress);}
      catch(e){
         if(!approveOmission||!e.photometryFailure||betaCancelRequested)throw e;
         const indices=isolatedPanelIndices(group.length,e.photometryFailure.edges);
         if(!indices.length)throw e;
         let coverage=null;
         try{coverage=estimateIsolatedCoverage(group,indices);}
         catch(err){if(betaCancelRequested)throw err;console.warningln("Omission coverage estimate unavailable: "+err);}
         const omitted=indices.map(i=>({jobId:group[i].jobId,filter:group[i].filter,registeredLights:group[i].registeredCount,
            seconds:group[i].registeredCount*group[i].exposureSeconds,reason:"No accepted stellar photometry overlap"}));
         let decision=approveOmission(omitted,coverage);
         if(decision&&decision.defer)decision=yield decision.task;
         if(decision!==true)throw e;
         console.warningln("Approved isolated panel omissions: "+JSON.stringify({panels:omitted,coverage:coverage}));
         const keep=(x,i)=>indices.indexOf(i)<0;
         const result=yield* saveFinalWeightedMosaic(projectedPaths.filter(keep),group.filter(keep),outputPath,coveragePath,weightPath,canvas,noiseCache,progress,supportPaths.filter(keep),null);
         result.omittedPhotometryPanels=omitted;result.omissionCoverage=coverage;
         return result;
      }
      const matchingSeconds=(Date.now()-matchStarted)/1000;
      reportMosaicStep(progress,group[0].filter+"/WEIGHTS","Measuring noise and computing panel weights");
      const models = finalPanelModels(group, referenceExposureSeconds, overlapModel, noiseCache);
      const typicalNoise=numericMedian(models.map(m=>m.effectiveNoise).filter(n=>Number.isFinite(n)&&n>0));
      models.forEach(function(m,i){
         const n=group[i].registeredCount;
         if(n===1||(typicalNoise>0&&m.effectiveNoise>3*typicalNoise)){
            m.reviewReason=n===1?"Only one registered frame":"Scaled noise above 3x filter median";
            console.warningln("PANEL REVIEW "+m.jobId+": "+m.reviewReason+"; retained with relative weight "+m.weight.toFixed(4));
         }
      });
      const accumulationStarted=Date.now();
      let numerator = null, denominator = null;
      try {
         const budget=stripBudget(),disk=budget===null||budget<workingPixels*4*4+largestProjectionBytes(projectedPaths.concat(supportPaths),canvas)+256*1024**2;
         if(disk){
            console.noteln("Using disk strips for "+group[0].filter+" weighted accumulation.");
            weightedDiskStrips(projectedPaths,supportPaths,group,models,workingRect,canvas,outputPath,coveragePath,weightPath,progress);
         }else{
         resourceGuardAllocation("Mosaic accumulators and next panel",workingPixels*4*4+256*1024*1024);
         numerator = new ImageWindow(workingRect.width, workingRect.height, 1, 32, true, false, uniqueViewId("AH_SIGNAL_SUM"));
         denominator = new ImageWindow(workingRect.width, workingRect.height, 1, 32, true, false, uniqueViewId("AH_WEIGHT_SUM"));
         for (let panelIndex = 0; panelIndex < projectedPaths.length; ++panelIndex) {
            reportMosaicStep(progress,group[0].filter+"/ACCUMULATE","Adding panel "+group[panelIndex].jobId,panelIndex,projectedPaths.length);
            let panelWindow = null, supportWindow = null;
            try {
               panelWindow = openCroppedProjection(projectedPaths[panelIndex], workingRect, "AH_PANEL_" + safeKey(group[panelIndex].jobId));
               const id = panelWindow.mainView.id;
               const model = models[panelIndex];
               supportWindow=openCroppedProjection(supportPaths[panelIndex],workingRect,"AH_PANEL_SUPPORT");
               featherValidSupport(supportWindow.mainView,featherPixels,progress);
               const valid = supportWindow.mainView.id;
               const transformed = "(" + id + "*" + pixelMathNumber(model.totalScale) + "+(" + panelBackgroundExpression(model,workingRect) + "))";
               const weight = pixelMathNumber(model.weight);
               const effectiveWeight = "(" + valid + "*" + weight + ")";
               if(String(group[panelIndex].filter).toUpperCase()==="OIII" && model.backgroundSurfaces && model.backgroundSurfaces.length){
                  const timing=exactSignalBands(panelWindow.mainView,supportWindow.mainView,numerator.mainView,model,workingRect,function(y,h){
                     const info=model.jobId+" · processing row "+(y+1)+" of "+h;
                     reportMosaicStep(progress,group[0].filter+"/ACCUMULATE",info,panelIndex*h+y,projectedPaths.length*h);
                     console.noteln(info);
                  });
                  console.noteln("OIII exact band timing "+group[panelIndex].jobId+": "+JSON.stringify(timing));
               }else{
                  pixelMathApplyInPlace("$T+(" + effectiveWeight + "*" + transformed + ")", numerator.mainView);
               }
               pixelMathApplyInPlace("$T+(" + effectiveWeight + ")", denominator.mainView);
            } finally {
               if (supportWindow && !supportWindow.isNull) supportWindow.forceClose();
               if (panelWindow && !panelWindow.isNull) panelWindow.forceClose();
            }
            checkpointRunLog();
         }

         const denominatorId = denominator.mainView.id;
         pixelMathApplyInPlace("iif(" + denominatorId + ">0,$T/" + denominatorId + ",0)", numerator.mainView);
         reportMosaicStep(progress,group[0].filter+"/SAVE","Saving final master and coverage/weight products");
         embedLocalProduct(numerator.mainView, outputPath, masterLightId(group[0].filter), canvas, workingRect);

         if (weightPath) embedLocalProduct(denominator.mainView, weightPath, "AH_FINAL_WEIGHT", canvas, workingRect);
         if (coveragePath) {
            let coverage = null;
            try {
               coverage = pixelMathCreateGrayImage("iif(" + denominatorId + ">0,1,0)", workingRect.width, workingRect.height,
                  uniqueViewId("AH_FINAL_COVERAGE"), denominator.mainView);
               embedLocalProduct(coverage.mainView, coveragePath, "AH_FINAL_COVERAGE", canvas, workingRect);
            } finally {
               if (coverage && !coverage.isNull) coverage.forceClose();
            }
         }
         }
         return {
            referenceExposureSeconds: referenceExposureSeconds,
            matchingSeconds: matchingSeconds,
            accumulationSeconds: (Date.now()-accumulationStarted)/1000,
            overlapReferenceJobId: overlapModel.referenceJobId,
            overlapEdges: overlapModel.edges,
            backgroundValidation: overlapModel.backgroundValidation,
            panels: models,
            workingRect: workingRect,
            featherPixels: featherPixels,
            accumulator: disk?"DISK_STRIPS_1":"LOW_SWAP_SEQUENTIAL_NATIVE_PIXELMATH_1",
            normalization: "STELLAR_PHOTOMETRY_JOINT_BACKGROUND_1",
            edgeTapering: "VALID_FOOTPRINT_CAPPED_CHAMFER_3_4_SMOOTHSTEP_1"
         };
      } finally {
         if (numerator && !numerator.isNull) numerator.forceClose();
         if (denominator && !denominator.isNull) denominator.forceClose();
      }
   }

   function localProjectionDirectory(root,canvas) {
      return root+"/reprojected_"+stableHashText(PROJECTION_LAYOUT_VERSION+"|"+JSON.stringify(canvasGeometrySpecification(canvas)));
   }
   function projectionCachePath(root, panel, canvas) {
      const projectionRoot = localProjectionDirectory(root,canvas);
      ensureDirectory(projectionRoot);
      return projectionRoot + "/" + safeKey(panel.jobId) + "_" + safeKey(panel.revision) + (panel.gridCheck?"_grid51":panel.directMasterRepair?"_astrepair4":"") + "_canvas.xisf";
   }

   function mosaicProgressJobs(manifest,options) {
      const filters={};includedIntegrationJobs(manifest).forEach(function(job){if(job.filter)filters[job.filter]=true;});
      const jobs=[];
      function add(id,label){jobs.push({jobId:id,label:label,lightFrames:"—",integrationMethod:"MOSAIC_STEP",progressKind:"Step"});}
      add("SOLVE","Plate solve panel masters");add("CANVAS","Shared sky canvas");
      Object.keys(filters).sort(mosaicFilterSort).forEach(function(filter){
         add(filter+"/CHECK",filter+" — Check cached master");
         add(filter+"/PROJECT",filter+" — Reprojection and valid footprints");
         if(options.generatePreviews)add(filter+"/PREVIEW",filter+" — Optional coverage preview");
         add(filter+"/MATCH",filter+" — Photometry and background matching");
         add(filter+"/WEIGHTS",filter+" — Noise estimates and weights");
         add(filter+"/ACCUMULATE",filter+" — Weighted panel accumulation");
         add(filter+"/SAVE",filter+" — Save master and maps");
      });
      add("COMMON_SUPPORT","Selected filter footprints");
      add("AUTOCROP","Find maximum common rectangle");add("CROP_CHANNELS","Save cropped FITS masters");
      const plan=outputPlan(Object.keys(filters));
      if(options.gradientMono)plan.mono.forEach(function(n){add("GRADIENT/"+n,"GradientCorrection "+n);});
      plan.colors.forEach(function(m){add("COMBINE_"+m.filter,"ChannelCombination "+m.filter);
         if(options.gradientColor)add("GRADIENT/"+m.filter,"GradientCorrection "+m.filter);});
      add("FINALIZE","Save final master index");add("VERIFY_OUTPUTS","Verify final FITS headers and geometry");add("FINALIZE_PROJECT","Save completed project");add("CLEANUP","Cleanup after successful output");add("OPEN_OUTPUTS","Open final FITS masters");
      return jobs;
   }

   function reportMosaicStep(progress,stage,detail,current,total,reused) {
      betaOperation(stage,detail);
      if(progress)progress(detail,{stage:stage,current:current||0,total:total||0,reused:reused===true});
   }

   function MosaicStepTracker(jobs,monitor,checkpoint) {
      this.jobs=jobs;this.monitor=monitor;this.checkpoint=checkpoint;
      this.active=-1;this.startedAt=0;this.reused=false;this.entries=[];this.rows=jobs.map(j=>monitor.jobs.findIndex(k=>k.progressKind && k.jobId===j.jobId));
   }
   MosaicStepTracker.prototype.finish=function(status){
      if(this.active<0)return;
      const elapsed=Date.now()-this.startedAt,job=this.jobs[this.active];
      this.entries.push({stage:job.jobId,status:status|| (this.reused?"REUSED":"COMPLETE"),elapsedMilliseconds:elapsed});
      console.noteln("<end><cbr>Mosaic step timing: "+job.jobId+" / "+this.entries[this.entries.length-1].status+" / "+formatDuration(elapsed));
      if(status!=="FAILED")this.monitor.finishJob(this.rows[this.active],elapsed,this.reused?"Compatible final master reused":"",this.reused);
      this.active=-1;
      if(this.checkpoint)this.checkpoint(this.entries);
   };
   MosaicStepTracker.prototype.update=function(detail,event){
      if(betaCancelRequested)throw new Error('User canceled: stop requested after current operation');
      if(event && (this.active<0 || this.jobs[this.active].jobId!==event.stage))betaOperation(event.stage,detail);
      if(event){
         const index=this.jobs.map(function(job){return job.jobId;}).indexOf(event.stage);
         if(index<0)throw new Error("Unknown mosaic progress step: "+event.stage);
         if(index!==this.active){this.finish();this.active=index;this.startedAt=Date.now();this.reused=false;this.monitor.startJob(this.rows[index]);}
         this.reused=event.reused;
      }
      if(this.active>=0)this.monitor.updateOperation(this.rows[this.active],this.jobs[this.active].label,event?event.current:0,event?event.total:0,detail);
   };
   MosaicStepTracker.prototype.fail=function(error,continuing){
      const active=this.active;this.finish("FAILED");this.monitor.failJob(active<0?-1:this.rows[active],String(error),continuing);
   };

   function runMosaicStage(manifest, projectDirectory, scaleArcsec, options, progress, tracker) {
      boundaryEvidenceCache=null;
      photometryDiagnosticExports=0;
      validateSavedProject(manifest);
      options = options || {};
      const discardProjected = false; // Public Beta 18 cleanup is deferred until all final outputs pass verification.
      const generatePreviews = options.generatePreviews === true;
      const generateDiagnosticMaps = options.generateDiagnosticMaps === true;
      const panels = mosaicPanelList(manifest, projectDirectory);
      const scaleInfo = resolveMosaicScaleArcsec(panels, scaleArcsec);
      const effectiveScaleArcsec = scaleInfo.value;
      if (effectiveScaleArcsec > 0)
         console.noteln("<end><cbr>Solver scale: " + effectiveScaleArcsec.toFixed(3) + " arcsec/pixel (" + scaleInfo.source + ")");
      else
         console.warningln("<end><cbr>Solver scale could not be precomputed; using ImageSolver metadata fallback.");

      const root = projectOutputPath(projectDirectory, "mosaic");
      ensureDirectory(root);
      const suggestedSwapDirectory = projectOutputPath(projectDirectory, "pixinsight-swap");

      console.warningln("<end><cbr>PixInsight swap note: AstroHog cannot safely override PixInsight global swap preferences. " +
         "If PixInsight is still using C:/Users/.../AppData/Local/Temp, set Edit > Global Preferences > Directories and Network > Swap storage directories to: " +
         suggestedSwapDirectory + " and Apply Global (F6). AstroHog also limits simultaneous large image windows to reduce swap demand.");
      const statePath = root + "/mosaic-state.json";
      let previousState = null;
      try { if (fileExists(statePath)) previousState = readJson(statePath); }
      catch (stateError) { console.warningln("<end><cbr>Could not read prior mosaic state for cache hydration: " + stateError); }
      const noiseCachePath = root + "/noise-cache.json";
      let noiseCache = noiseCacheFromPreviousState(previousState, panels);
      try {
         if (fileExists(noiseCachePath)) {
            const savedNoise = readJson(noiseCachePath);
            Object.keys(savedNoise || {}).forEach(function (key) {
               if (isFinite(savedNoise[key]) && savedNoise[key] > 0) noiseCache[key] = savedNoise[key];
            });
         }
      } catch (noiseError) {
         console.warningln("<end><cbr>Could not read noise cache: " + noiseError);
      }

      const solveDirectory = root + "/solved_" + stableHashText("SOLVER_3_WCS_CENTER_CATALOG_VERIFIED|" + effectiveScaleArcsec);
      ensureDirectory(solveDirectory);
      const repairJobs=photometryRepairJobs(previousState,panels);
      const gridChecks=(previousState && previousState.gridCheckedJobs || []).slice();
      if(previousState && previousState.status==="FAILED") (previousState.photometryFailures||[]).forEach(f=>(f.isolatedJobs||[]).forEach(id=>{if(gridChecks.indexOf(id)<0)gridChecks.push(id); }));
      panels.forEach(function(panel){
         panel.gridCheck=gridChecks.indexOf(panel.jobId)>=0;
         panel.directMasterRepair=repairJobs.indexOf(panel.jobId)>=0;
         panel.recoverySeeds=panels.filter(function(other){return other.filter!==panel.filter&&typeof other.ra==="number"&&typeof other.dec==="number";})
            .map(function(other){return {ra:other.ra,dec:other.dec,d:angularSeparationArcmin(panel.ra,panel.dec,other.ra,other.dec)};})
            .filter(function(v){return isFinite(v.d)&&v.d<60;}).sort(function(a,b){return a.d-b.d;}).slice(0,2);
      });
      if(repairJobs.length)console.warningln("<end><cbr>Targeted direct-master astrometric repair for prior disconnected photometry: "+repairJobs.join(", ")+". Existing integrations and unrelated filter mosaics remain reusable.");
      const solvedPaths = [], groups = {}, omittedSolves=[];
      for (let index = 0; index < panels.length; ++index) {
         reportMosaicStep(progress,"SOLVE","Plate solving: "+panels[index].jobId,index,panels.length);
         const panel=panels[index];
         try {panel.solvedPath=solveMosaicPanel(panel,solveDirectory,effectiveScaleArcsec);}
         catch(err){
            if(!err.confirmedFieldMismatch || betaCancelRequested || options.continueUnsolved===false ||
               !panels.some(function(other){return other!==panel && other.filter===panel.filter;}))throw err;
            omittedSolves.push({jobId:panel.jobId,filter:panel.filter,registeredLights:panel.registeredCount,seconds:panel.registeredCount*panel.exposureSeconds,reason:String(err)});
            console.warningln("Continuing without unsolved panel "+panel.jobId+": "+panel.registeredCount+" registered lights, "+panel.registeredCount*panel.exposureSeconds+" s omitted. Coverage and crop may change.");
            checkpointRunLog();
            continue;
         }
         solvedPaths.push(panels[index].solvedPath);
         if (!groups[panels[index].filter]) groups[panels[index].filter] = [];
         groups[panels[index].filter].push(panels[index]);
         checkpointRunLog();
      }

      omittedSolves.forEach(function(o){if(!groups[o.filter])throw new Error("No solved panel remains for "+o.filter+". Mosaic stopped; integrations retained.");});
      reportMosaicStep(progress,"CANVAS","Computing and validating the shared mosaic canvas");
      const canvas = mosaicCanvas(solvedPaths, root + "/canvas_wcs_center_verified.json");
      preflightFITSWCS(canvas,projectDirectory);
      const finishing=normalizedFinishingOptions(options);
      if(finishing.gradientMono||(finishing.gradientColor&&outputPlan(Object.keys(groups)).colors.length))configuredGradientCorrection(finishing);
      if(finishing.optimizeCropRotation){
         const probeRect={mode:"ROTATED",angleRadians:0.3,sourceOriginX:canvas.specification.width/2,sourceOriginY:canvas.specification.height/2,width:32,height:32};
         const rotated=rotatedCropMetadata(canvas.metadata,probeRect);
         console.noteln("<end><cbr>Testing rotated WCS metadata and FITS round trip before mosaic processing.");
         preflightFITSWCS({metadata:rotated,specification:{width:32,height:32}},projectDirectory);
      }
      const finalRoot = projectOutputPath(projectDirectory, "masters");
      ensureDirectory(finalRoot);
      const output = {
         status: "RUNNING",
         mode: "FINAL_RGBSHO_LINEAR_MASTERS_1",
         filters: [],
         photometryFailures:[],omittedPhotometryPanels:[],omissionCoverage:[],
         gridCheckedJobs:gridChecks, astrometryRepairs:repairJobs.slice(), omittedUnsolvedPanels:omittedSolves,
         retainedFilterCaches:previousState?(previousState.filters||[]).concat(previousState.retainedFilterCaches||[]).filter(function(f,i,a){return a.findIndex(function(v){return v.filter===f.filter;})===i;}):[],
         canvas: canvas.specification,
         solverScaleArcsec: effectiveScaleArcsec,
         solverScaleSource: scaleInfo.source,
         previewMode: generatePreviews ? "COVERAGE_AVERAGE_DIAGNOSTIC_ONLY" : "DISABLED",
         generateDiagnosticMaps: generateDiagnosticMaps,
         finalRoot: finalRoot,
         normalization: "MATCHED_STELLAR_SCALE_JOINT_BACKGROUND",
         accumulation: "LOW_SWAP_SEQUENTIAL_WEIGHTED",
         commonFootprint: "SEPARATE_RGB_SHO_SUPPORT_MASKS_V2",
         recipeVersion: FINAL_MOSAIC_RECIPE_VERSION,
         featherPixels: FINAL_MOSAIC_FEATHER_PIXELS,
         warning: "Development matching recipe: same-filter aperture photometry, jointly constrained smooth background surfaces, approximate inverse-variance master weights, valid-footprint distance feathering and sequential native accumulation. Actual image quality and runtime require PixInsight validation; no automated DBE or calibrated SNR map is claimed."
      };
      saveJson(statePath, output);

      const retryFirst=new Set(previousState?
         (previousState.photometryFailures||[]).concat(previousState.omittedPhotometryPanels||[]).map(f=>f.filter):[]);
      const filters = Object.keys(groups).sort(function(a,b){return Number(retryFirst.has(b))-Number(retryFirst.has(a))||mosaicFilterSort(a,b);});
      try {
         const reviews=new ReviewQueue(tracker.monitor,filters);
         const approve=options.allowIsolatedPanels?function(panels,coverage){
            const label=panels.map(p=>p.jobId).join(", ");
            console.warningln("Awaiting decision on isolated panels: "+label+"; "+JSON.stringify(coverage));
            checkpointRunLog(true);
            return reviews.offer(label,later=>askForOmission(panels,coverage,later));
         }:null;
         const processFilter=function*(filter){
            const group=groups[filter];
            const exposureGroups = {};
            for (let exposureIndex = 0; exposureIndex < group.length; ++exposureIndex) {
               const exposureLabel = group[exposureIndex].exposureSeconds !== null && isFinite(group[exposureIndex].exposureSeconds)
                  ? exposureKey(group[exposureIndex].exposureSeconds) + "s" : "UNKNOWN";
               exposureGroups[exposureLabel] = (exposureGroups[exposureLabel] || 0) + 1;
            }
            const exposureLabels = Object.keys(exposureGroups).sort();
            if (exposureLabels.length > 1)
               console.warningln("<end><cbr>Filter " + filter + " includes mixed exposure groups (" + exposureLabels.join(", ") + "); stellar photometry measures final-panel scaling independently of exposure headers.");

            const supportFilters = ["R", "G", "B"].indexOf(filter) >= 0 ? ["R", "G", "B"] : ["SII", "HA", "OIII"];
            const supportPaths = [];
            supportFilters.forEach(function (name) {
               (groups[name] || []).forEach(function (panel) { supportPaths.push(panel.solvedPath); });
            });
            const boundaryEvidence=loadBoundaryEvidence(projectDirectory,group,canvas);
            if(!boundaryEvidence)console.noteln("Using overlap and panel interior validation: "+filter);
            const filterRecipe=finalRecipeForFilter(filter);
            const key = stableHashText("FILTER_GEOMETRY_CACHE_2|" + filterRecipe + "|" + JSON.stringify(finalCanvasGeometry(canvas.specification)) + "|" +
               group.map(function (panel) { return panel.solvedPath; }).sort().join("|")+(boundaryEvidence?"|BOUNDARY|"+boundaryEvidence.fingerprint:""));
            let directory = root + "/" + safeKey(filter) + "/" + key;
            ensureDirectory(directory);
            let previewPath = directory + "/preview_" + safeKey(filter) + ".xisf";
            const uncroppedRoot=root+"/uncropped_masters";ensureDirectory(uncroppedRoot);
            let masterPath = uncroppedRoot + "/" + masterLightId(filter) + ".xisf";
            let coveragePath = directory + "/coverage_" + safeKey(filter) + ".xisf";
            let weightPath = directory + "/weightsum_" + safeKey(filter) + ".xisf";
            let marker = directory + "/final-master.json";
            const projectionPaths = group.map(function (panel) { return projectionCachePath(root, panel, canvas); });
            const expected = {
               mode: output.mode,
               inputPaths: group.map(function (panel) { return panel.masterPath; }),
               solvedPaths: group.map(function (panel) { return panel.solvedPath; }),
               projectionPaths: projectionPaths,
               canvas: canvas.specification,
               normalization: output.normalization,
               accumulation: output.accumulation,
               commonFootprint: output.commonFootprint,
               recipeVersion: filterRecipe,
               featherPixels: output.featherPixels,
               generateDiagnosticMaps: generateDiagnosticMaps
            };
            if(filter==="OIII")expected.boundaryEvidenceFingerprint=boundaryEvidence?boundaryEvidence.fingerprint:null;

            const reusable=reusablePreviousFilter(previousState,filter,expected,projectDirectory);
            if(reusable){
               directory=reusable.directory;marker=reusable.marker;masterPath=reusable.master;
               coveragePath=reusable.coverage;weightPath=reusable.weight||weightPath;
               previewPath=directory+"/preview_"+safeKey(filter)+".xisf";
               console.noteln("<end><cbr>Reusing compatible legacy filter cache by input identities and sky geometry: "+filter);
            }
            reportMosaicStep(progress,filter+"/CHECK","Checking compatible final "+filter+" master");
            let reused = false;
            let weightDetails = { referenceExposureSeconds: null, panels: [] };
            const haveMaps = fileExists(coveragePath) && (!generateDiagnosticMaps || fileExists(weightPath));
            // Retain a compatible legacy source in place; final cropped FITS use distinct paths.
            const legacyMaster=finalRoot+"/"+masterLightId(filter)+".xisf";
            if(!fileExists(masterPath) && fileExists(legacyMaster) && fileExists(marker)){
               const legacy=readJson(marker);
               if(legacy.masterPath===legacyMaster && sameFinalMosaicCache(legacy,expected))masterPath=legacyMaster;
            }
            if (fileExists(masterPath) && haveMaps && fileExists(marker)) {
               const savedMarker = readJson(marker);
               if (sameFinalMosaicCache(savedMarker, expected)&&mosaicMasterOriginMatches(masterPath,marker,savedMarker,filter)) {
                  reused = true;
                  weightDetails = savedMarker.weights || weightDetails;
                  console.noteln("<end><cbr>Trusted final " + filter + " master reused: " + masterPath);
               }
            }

            if(!reused){
               const missing=[];
               if(!fileExists(masterPath))missing.push("master: "+masterPath);
               if(!fileExists(coveragePath))missing.push("coverage: "+coveragePath);
               if(generateDiagnosticMaps&&!fileExists(weightPath))missing.push("weights: "+weightPath);
               if(!fileExists(marker))missing.push("marker: "+marker);
               console.noteln("<end><cbr>FINAL CACHE MISS "+filter+": "+(missing.length?missing.join("; "):"all required files exist"));
               if(fileExists(marker)){
                  const saved=readJson(marker),differences=mosaicCacheDifferences(saved,expected);
                  console.noteln("<end><cbr>FINAL CACHE DIFFERING FIELDS "+filter+": "+JSON.stringify(differences));
                  differences.forEach(function(name){console.noteln("<end><cbr>FINAL CACHE FIELD "+filter+"/"+name+": "+JSON.stringify({saved:saved[name],expected:expected[name]}));});
               }
            }
            if(reused){
               mosaicProgressJobs({integrationPlan:[{filter:filter}]},options).forEach(function(job){
                  if(job.jobId.indexOf(filter+"/")===0)reportMosaicStep(progress,job.jobId,"Compatible final "+filter+" master reused",1,1,true);
               });
            }
            if (!reused) {
               const projectedPaths = [],supportPaths = [];
               for (let panelIndex = 0; panelIndex < group.length; ++panelIndex) {
                  reportMosaicStep(progress,filter+"/PROJECT","Reprojection and valid footprint: "+group[panelIndex].jobId,panelIndex,group.length);
                  projectedPaths.push(reprojectPanel(group[panelIndex].solvedPath, projectionPaths[panelIndex], canvas));
                  supportPaths.push(projectedPanelSupport(group[panelIndex].solvedPath,projectionPaths[panelIndex]+".support.xisf",canvas));
                  checkpointRunLog();
               }
               if (generatePreviews) {
                  reportMosaicStep(progress,filter+"/PREVIEW","Generating optional coverage-average preview for "+filter);
                  saveMosaicPreview(projectedPaths, previewPath, canvas);
               }
               progress("Building FINAL " + filter + " master: overlap matching + low-swap weighted accumulation");
               const originPath=masterPath+".astrohog-origin.json";
               if(fileExists(originPath))File.remove(originPath);
               try {weightDetails = yield* saveFinalWeightedMosaic(projectedPaths, group, masterPath,
                  coveragePath, generateDiagnosticMaps ? weightPath : null,
                  canvas, noiseCache, progress, supportPaths, approve);}
               catch(e){
                  if(!e.photometryFailure||betaCancelRequested)throw e;
                  output.photometryFailures.push(e.photometryFailure);
                  output.photometryFailure=output.photometryFailures[0];
                  console.warningln("Filter "+filter+" withheld; continuing remaining filters: "+e);
                  if(progress)progress("Photometry failed for "+filter+"; continuing other filters",{failed:true,error:String(e)});
                  saveJson(statePath,output);checkpointRunLog();return;
               }
               const completedUtc=(new Date()).toISOString();
               saveJson(marker, {
                  mode: output.mode,
                  inputPaths: expected.inputPaths,
                  solvedPaths: expected.solvedPaths,
                  projectionPaths: expected.projectionPaths,
                  boundaryEvidenceFingerprint: expected.boundaryEvidenceFingerprint,
                  canvas: expected.canvas,
                  normalization: expected.normalization,
                  accumulation: expected.accumulation,
                  commonFootprint: expected.commonFootprint,
                  recipeVersion: expected.recipeVersion,
                  featherPixels: expected.featherPixels,
                  generateDiagnosticMaps: expected.generateDiagnosticMaps,
                  weights: weightDetails,
                  masterPath: masterPath,
                  completedUtc: completedUtc
               });
               saveJson(originPath,{markerPath:canonicalPath(marker),completedUtc:completedUtc,
                  recipeVersion:filterRecipe,bytes:betaFileBytes(masterPath)});
               saveJson(noiseCachePath, noiseCache);
               if (discardProjected)
                  projectedPaths.forEach(function (path) {
                     try {
                        if (fileExists(path)) File.remove(path);
                        if (fileExists(path + ".json")) File.remove(path + ".json");
                        if (fileExists(path + ".support.xisf")) File.remove(path + ".support.xisf");
                        if (fileExists(path + ".support.xisf.json")) File.remove(path + ".support.xisf.json");
                     } catch (error) {
                        console.warningln("<end><cbr>Cannot remove cached projection: " + path + ": " + error);
                     }
                  });
            }

            logPanelBackgroundSummary(filter,weightDetails,group,canvas,reused);
            const om=weightDetails.omittedPhotometryPanels||[];
            const used=(p)=>!om.some(o=>o.jobId===p.jobId);
            output.omittedPhotometryPanels=output.omittedPhotometryPanels.concat(om);
            if(om.length)output.omissionCoverage.push({filter:filter,coverage:weightDetails.omissionCoverage||null});
            let panelDepthPath=null;
            if(generateDiagnosticMaps){
               try{panelDepthPath=panelDepthOverview(group.filter(used),projectionPaths.filter((p,i)=>used(group[i])),canvas,projectDirectory);}
               catch(e){if(betaCancelRequested)throw e;console.warningln("Panel count overview unavailable for "+filter+": "+e);}
            }
            output.filters.push({panelDepthPath:panelDepthPath,
               filter: filter,
               panels: group.filter(used).length,
               incomplete: om.length>0||omittedSolves.some(function(p){return p.filter===filter;}),
               exposureGroups: exposureGroups,
               referenceExposureSeconds: weightDetails.referenceExposureSeconds || null,
               overlapReferenceJobId: weightDetails.overlapReferenceJobId || null,
               masterPath: masterPath,
               previewPath: generatePreviews ? previewPath : null,
               coveragePath: coveragePath,
               weightMapPath: generateDiagnosticMaps ? weightPath : null,
               mapReused:reused,
               reused: reused,
               weights: weightDetails
            });
            saveJson(statePath, output);
            checkpointRunLog();
         };
         let work;
         while((work=reviews.next())!==null){
            const iterator=work.iterator||processFilter(work.key);
            if(work.iterator){
               tracker.update("Resuming panel decision",{stage:work.key+"/MATCH"});
               tracker.startedAt-=work.elapsed;
               tracker.monitor.jobStartedAt[work.row]=tracker.startedAt;
            }
            const step=iterator.next(work.answer);
            if(!step.done){
               if(tracker.active<0||tracker.jobs[tracker.active].jobId!==work.key+"/MATCH")throw Error("Unexpected review outside filter matching.");
               const index=tracker.active;tracker.active=-1;
               reviews.park(step.value,work.key,iterator,tracker.rows[index],Date.now()-tracker.startedAt);
            }else tracker.finish();
         }
         output.filters.sort((a,b)=>filters.indexOf(a.filter)-filters.indexOf(b.filter));

         saveJson(noiseCachePath, noiseCache);
         let acceptMissing=false;
         if(omittedSolves.length && !output.photometryFailures.length && !betaCancelRequested && options.continueUnsolved!==false){
            const lost=omittedSolves.map(p=>p.jobId+" ("+p.registeredLights+" frames, "+(p.seconds/60).toFixed(1)+" min)").join("\n");
            acceptMissing=(new MessageBox("Catalog matching failed:\n"+lost+"\n\nFinish without these panels for this run only? The common crop can lose sky and color coverage. All integrations will be retained for retry.\n\nNo: keep partial masters only.",SCRIPT_NAME,StdIcon_Question,StdButton_No,StdButton_Yes)).execute()===StdButton_Yes;
            console.warningln("Unsolved panel omission approved for this run: "+acceptMissing);
         }
         if(output.photometryFailures.length||(omittedSolves.length&&!acceptMissing)){
            const reasons=[];
            if(output.photometryFailures.length)reasons.push("Photometry failed for "+output.photometryFailures.map(f=>f.filter).join(", "));
            if(omittedSolves.length)reasons.push("Missing solved panels: "+omittedSolves.map(p=>p.jobId).join(", "));
            const failure=new Error(reasons.join("; ")+". Partial filter mosaics retained; common crop and color masters withheld.");
            failure.photometryFailure=output.photometryFailures[0];
            failure.reviewJobIds=Array.from(new Set(omittedSolves.map(p=>p.jobId).concat([].concat.apply([],output.photometryFailures.map(f=>f.isolatedJobs||[])))));
            failure.partialFilters=output.filters.slice();throw failure;
         }
         const canonicalFilterOrder = outputPlan(includedIntegrationJobs(manifest).map(function(job){return job.filter;})).mono;
         const indexedMasters = [];
         for (let orderIndex = 0; orderIndex < canonicalFilterOrder.length; ++orderIndex) {
            const wanted = canonicalFilterOrder[orderIndex];
            for (let resultIndex = 0; resultIndex < output.filters.length; ++resultIndex) {
               const result = output.filters[resultIndex];
               if (String(result.filter).toUpperCase() === wanted) {
                  indexedMasters.push({
                     filter: result.filter,
                     masterPath: result.masterPath,
                     panels: result.panels,
                     exposureGroups: result.exposureGroups,
                     referenceExposureSeconds: result.referenceExposureSeconds,
                     overlapReferenceJobId: result.overlapReferenceJobId
                  });
                  break;
               }
            }
         }
         reportMosaicStep(progress,"COMMON_SUPPORT","Building common footprints for included filters");
         applyCommonColorSupport(output.filters, projectDirectory);
         const products=finishCroppedMasters(output.filters,projectDirectory,progress,canvas,options);
         indexedMasters.forEach(function(item){const f=output.filters.filter(function(v){return v.filter===item.filter;})[0];if(f){item.masterPath=f.masterPath;item.crop=f.crop;}});
         const visualPreviews=[];output.visualPreviews=[];
         output.crop=products.crop;output.colorMasters=products.colorMasters;output.finishingOptions=normalizedFinishingOptions(options);
         output.productMode="FULL_RESOLUTION_COMMON_CROP_FITS_RGB_SHO_HOO_1";
         reportMosaicStep(progress,"FINALIZE","Saving final master index and mosaic state");
         const finalIndexPath = finalRoot + "/RGBSHO-final-masters.json";
         saveJson(finalIndexPath, {
            schemaVersion: 1,
            generatorVersion: SCRIPT_VERSION,
            status: indexedMasters.length === canonicalFilterOrder.length ? "COMPLETE" : "INCOMPLETE",
            order: canonicalFilterOrder,
            masters: indexedMasters,
            visualPreviews: visualPreviews,
            colorMasters: products.colorMasters,
            crop: products.crop,
            finishingOptions:normalizedFinishingOptions(options),
            omittedUnsolvedPanels:output.omittedUnsolvedPanels,omittedPhotometryPanels:output.omittedPhotometryPanels,omissionCoverage:output.omissionCoverage,
            canvas: canvas.specification,
            processing: {
               exposureNormalization: true,
               robustOverlapPhotometricMatching: true,
               robustOverlapBackgroundMatching: true,
               inverseVarianceWeighting: true,
               sequentialLowSwapAccumulation: true,
               edgeTapering: true
            },
            completedUtc: (new Date()).toISOString()
         });
         if (indexedMasters.length !== canonicalFilterOrder.length)
            console.warningln("<end><cbr>Final master set is incomplete: " + indexedMasters.length + " / "+canonicalFilterOrder.length+" planned filters were produced.");
         else
            console.noteln("<end><cbr><b>FINAL RGBSHO MASTER SET READY:</b> " + finalRoot);

         output.finalMasterIndexPath = finalIndexPath;
         output.status = indexedMasters.length === canonicalFilterOrder.length ? "COMPLETE" : "INCOMPLETE";
         output.completedUtc = (new Date()).toISOString();
         saveJson(statePath, output);
         return output;
      } catch (error) {
         output.status = "FAILED";
         output.error = String(error);
         if(error.photometryFailure)output.photometryFailure=error.photometryFailure;
         saveJson(statePath, output);
         throw error;
      }
   }

   function blinkFilterRegistered(paths,indices,lights,flags,skip) {
      const requested=new Set(skip.map(reportFrameKey)),allowed=new Set(flags.map(f=>reportFrameKey(f.inputPath)));
      const kept=[],removed=[];
      if(indices.length!==paths.length)throw Error("Cannot reconcile the registered frame order for review.");
      paths.forEach(function(path,i){
         const src=lights[indices[i][1]],key=reportFrameKey(src);
         if(requested.has(key)&&allowed.has(key))removed.push(src);else kept.push(path);
      });
      if(removed.length!==requested.size||new Set(removed.map(reportFrameKey)).size!==removed.length)
         throw Error("Cannot match Blink skips to registered inputs; stopped before integration.");
      return {paths:kept,removed:removed};
   }
   function blinkCells(f){
      if(!f)return [];
      if(Array.isArray(f.cells))return f.cells;
      const match=/grid row\/column ([1-7]\/[1-7](?:, [1-7]\/[1-7])*)/.exec(String(f.reason||""));
      return match?match[1].split(", ").map(v=>v.split("/").map(Number)):[];
   }
   function reviewFrameRows(job, extraFailures) {
      const result=job.processingResult||{},lights=job.lightPaths||[],calibrated=result.calibratedPaths||[];
      const reasons=new Map(),mapping=new Map();
      const used=reportIntegratedSources(job,result);
      if(used.complete)used.paths.forEach((p,i)=>mapping.set(reportFrameKey(p),result.registeredPaths[i]));
      (extraFailures||[].concat(result.registrationFailures||[],result.preStackQualityFlags||[],job.qualityExclusion||[])).forEach(function(f){
         if(f&&f.inputPath)reasons.set(reportFrameKey(f.inputPath),f);
      });
      return lights.map(function(path,i){
         const key=reportFrameKey(path);
         const f=reasons.get(key)||reasons.get(reportFrameKey(resolveInputPath(path)))||
            (calibrated.length===lights.length&&calibrated[i]&&reasons.get(reportFrameKey(calibrated[i])))||null;
         const registered=f&&(f.registeredPath||mapping.get(key));
         return {path:path,reason:f?String(f.reason||"Rejected during preprocessing"):"",cells:blinkCells(f),
            registered:registered&&fileExists(registered)?registered:"",resolved:resolveInputPath(path)};
      }).sort(function(a,b){return Number(Boolean(b.reason))-Number(Boolean(a.reason));});
   }
   function blinkDecide(rows,choices,expired){
      const kept=[],skip=[],edits=new Map();
      rows.forEach(function(row){
         const action=choices.get(row.path);
         if(action==="keep")kept.push(row.path);
         else if(action==="exclude")edits.set(row.path,action);
         else if(action!==undefined)throw Error("Unsupported Blink decision. Choose Keep or Remove from plan.");
         else if(expired&&row.reason)skip.push(row.path);
      });
      if(expired&&edits.size)throw Error("Apply plan edits manually before resuming.");
      return {edits:edits,skip:skip,kept:kept};
   }
   function blinkZone(rc,W,H) {
      const n=Math.min(384,W,H),cx=.05+.90*(rc[1]-1)/6,cy=.05+.90*(rc[0]-1)/6;
      const x=Math.max(0,Math.min(W-n,Math.round(cx*W-n/2))),y=Math.max(0,Math.min(H-n,Math.round(cy*H-n/2)));
      return {x:x,y:y,w:n,h:n,cx:Math.round(x+n/2),cy:Math.round(y+n/2)};
   }
   function blinkOverlay(v,W,H,cells,active,exact) {
      // Midpoints of sample centers are the cell boundaries. The inner
      // outlines are the exact 384-pixel registered detector patches.
      const sx=W/v.step,sy=H/v.step,dx=v.ox/v.step,dy=v.oy/v.step;
      const svg=['<svg style="position:absolute;inset:0;pointer-events:none" width="100%" height="100%" viewBox="0 0 '+v.w+' '+v.h+'">'];
      const mw=Math.min(168,Math.round(v.w*.24)),mh=Math.min(116,Math.round(v.h*.25));
      const left=v.w-mw-8,top=v.h-mh-8;
      function rect(x,y,w,h,c,l,fill){
         svg.push('<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" fill="'+fill+'" stroke="'+c+'" stroke-width="'+l+'"/>');
      }
      if(exact)for(let i=0;i<6;++i){
         const f=.125+.15*i;
         rect(sx*f-dx,-dy,.1,sy,'#acd6ed',.6,'none');
         rect(-dx,sy*f-dy,sx,.1,'#acd6ed',.6,'none');
      }
      if(exact)cells.forEach(function(rc,k){
         const z=blinkZone(rc,W,H),color=k===active?'#ffdc54':'#ff794f';
         const x=z.x/v.step-dx,y=z.y/v.step-dy;
         rect(x,y,z.w/v.step,z.h/v.step,color,2,'none');
         svg.push('<text x="'+(x+3)+'" y="'+(y+15)+'" stroke="#151a20" stroke-width="3" paint-order="stroke" fill="'+color+'" font-family="sans-serif" font-size="14">'+rc.join('/')+'</text>');
      });
      if(!exact){
         rect(left,top,mw,mh,'#82909b',1,'#101923');
         for(let y=0;y<7;++y)for(let x=0;x<7;++x){
            const k=cells.findIndex(rc=>rc[0]===y+1&&rc[1]===x+1);
            rect(left+mw*x/7,top+mh*y/7,mw/7,mh/7,'#657785',.6,k<0?'none':k===active?'#ffdc54':'#e66444');
         }
         if(exact)rect(left+mw*v.ox/W,top+mh*v.oy/H,mw*v.w/W,mh*v.h/H,'white',1.6,'none');
      }
      return svg.join("")+'</svg>';
   }

   function blinkSTF(values){
      const median=numericMedian(values),sigma=1.4826*numericMedian(values.map(v=>Math.abs(v-median)));
      const low=Math.max(0,median-2.8*sigma),x=Math.max(1e-7,Math.min(.999999,(median-low)/Math.max(1e-7,1-low)));
      return {low:low,m:x*.75/(.25*(1-x)+x*.75)};
   }
   function blinkTone(v,stf){
      const t=Math.max(0,Math.min(1,(v-stf.low)/Math.max(1e-7,1-stf.low)));
      return isFinite(t)?Math.round(255*(1-stf.m)*t/(stf.m+(1-2*stf.m)*t)):0;
   }
   function blinkBase64(data){
      const digits="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",parts=[];
      let chunk="";
      for(let i=0;i<data.length;i+=3){
         const a=data[i],b=data[i+1]||0,c=data[i+2]||0;
         chunk+=digits[a>>2]+digits[((a&3)<<4)|(b>>4)]+(i+1<data.length?digits[((b&15)<<2)|(c>>6)]:"=")+(i+2<data.length?digits[c&63]:"=");
         if(chunk.length>=8192){parts.push(chunk);chunk="";}
      }
      parts.push(chunk);return parts.join("");
   }
   function blinkBitmap(w,h,line){
      const pitch=(w+3)&~3,off=1078,buf=new Uint8Array(off+pitch*h),head=new DataView(buf.buffer);
      buf[0]=66;buf[1]=77;head.setUint32(2,buf.length,true);head.setUint32(10,off,true);
      head.setUint32(14,40,true);head.setInt32(18,w,true);head.setInt32(22,-h,true);
      head.setUint16(26,1,true);head.setUint16(28,8,true);head.setUint32(34,pitch*h,true);
      head.setUint32(46,256,true);
      for(let i=0;i<256;i++){const p=54+i*4;buf[p]=buf[p+1]=buf[p+2]=i;}
      for(let j=0;j<h;j++)line(j,buf,off+j*pitch);
      return "data:image/bmp;base64,"+blinkBase64(buf);
   }
   function blinkLoad(row){
      let wins=[];
      try{
         wins=ImageWindow.open(row.resolved);
         if(!wins||wins.length!==1)throw Error("Expected one image.");
         const im=wins[0].mainView.image, values=[],stepX=Math.max(1,Math.floor(im.width/128)),stepY=Math.max(1,Math.floor(im.height/96));
         for(let y=Math.floor(stepY/2);y<im.height;y+=stepY){
            const data=readImageSamples(im,new Rect(0,y,im.width,y+1),0);
            for(let x=Math.floor(stepX/2);x<im.width;x+=stepX)if(isFinite(data[x]))values.push(data[x]);
         }
         if(!values.length)throw Error("No finite preview samples.");
         return {win:wins[0],stf:blinkSTF(values),cache:new Map()};
      }catch(e){
         (wins||[]).forEach(w=>{if(w&&!w.isNull)w.forceClose();});return {error:String(e)};
      }
   }
   function blinkRender(frame,width,height){
      const im=frame.win.mainView.image;
      const step=Math.max(1,im.width/width,im.height/height);
      const w=Math.max(1,Math.min(width,Math.floor(im.width/step))),h=Math.max(1,Math.min(height,Math.floor(im.height/step)));
      const ox=0,oy=0;
      const key=[step,w,h,ox,oy].join("|");
      if(frame.cache.has(key))return frame.cache.get(key);
      const url=blinkBitmap(w,h,function(j,buf,p){
         const y=Math.round(j*(im.height-1)/Math.max(1,h-1)),row=readImageSamples(im,new Rect(0,y,im.width,y+1),0);
         for(let x=0;x<w;x++)buf[p+x]=blinkTone(Number(row[Math.round(x*(im.width-1)/Math.max(1,w-1))]),frame.stf);
      });
      if(frame.cache.size>=3)frame.cache.delete(frame.cache.keys().next().value);
      const tile={url:url,ox:ox,oy:oy,w:w,h:h,step:step};frame.cache.set(key,tile);return tile;
   }
   function blinkPreload(rows,pool,notify){
      const snapshot=resourceSnapshot(),GiB=1024**3;
      const reserve=Math.max(2*GiB,(snapshot.totalBytes||0)*.20);
      const budget=snapshot.availableBytes===null?1*GiB:Math.max(0,(snapshot.availableBytes-reserve)*.75);
      let required=0;const pending=rows.filter(r=>!pool.has(r.path));
      pending.forEach(function(r){
         try{
            const h=betaHeader(r.resolved);const bytes=h.width*h.height*Math.max(1,h.channels)*8+12*1024**2;
            if(!Number.isFinite(bytes)||bytes<=0)throw Error("Invalid image dimensions.");
            required+=bytes;
         }catch(e){pool.set(r.path,{error:String(e),source:r.resolved});}
      });
      if(required>budget)throw Error("This review needs about "+(required/GiB).toFixed(1)+" GiB to preload, with "+(budget/GiB).toFixed(1)+" GiB safely available. Close other images/apps and reopen Blink.");
      pending.forEach(function(r,i){if(!pool.has(r.path)){notify(i+1,pending.length);const frame=blinkLoad(r);frame.source=r.resolved;pool.set(r.path,frame);}});
   }
   function blinkRelease(pool){
      pool.forEach(f=>{if(f.win&&!f.win.isNull)f.win.forceClose();});pool.clear();
   }

   function planAfterBlink(manifest, paths) {
      const next=JSON.parse(JSON.stringify(manifest)),removed=new Set(paths.map(reportFrameKey));
      const excluded=new Set(next.excludedGroupKeys||[]), changed=[];
      next.integrationPlan=next.integrationPlan.filter(function(job){
         const old=integrationGroupKey(job), keep=job.lightPaths.filter(p=>!removed.has(reportFrameKey(p)));
         if(keep.length===job.lightPaths.length)return true;
         changed.push(job.jobId);
         job.lightPaths=keep;job.lightFrames=keep.length;
         job.integrationMethod=smallStackMethod(keep.length);
         if(excluded.delete(old)&&keep.length&&!job.qualityExclusion)excluded.add(integrationGroupKey(job));
         delete job.processingResult;delete job.qualityExclusion;delete job.registrationRecoveryRecipe;
         job.executionStatus="PENDING";
         return keep.length>0;
      });
      next.excludedGroupKeys=Array.from(excluded);
      if(!includedIntegrationJobs(next).length)throw Error("Keep at least one included light group in the project.");
      next.frames=next.frames.filter(f=>!removed.has(reportFrameKey(f.path)));
      const retained=new Set(sourceInputPaths(next).map(reportFrameKey));
      Object.keys(next.sourceFileLocations||{}).forEach(k=>{if(!retained.has(k))delete next.sourceFileLocations[k];});
      next.summary=summarize(next.frames);next.calibrationPlan=buildCalibrationPlan(next.frames);
      next.processing.state="PLANNED";next.pipeline.completedStage="WBPP_CHUNK_PLANNING";next.pipeline.nextStage="WBPP_EXECUTION";
      return {manifest:next,changed:changed};
   }

   function applyBlinkChoices(ui, decisions, release) {
      const paths=Array.from(decisions.keys());if(!paths.length)return;
      decisions.forEach(function(action){
         if(action!=="exclude")throw Error("Blink can only remove lights from the plan.");
      });
      const update=planAfterBlink(ui.currentManifest,paths);
      validateSavedProject(update.manifest);
      betaSafeLogWrite(projectOutputPath(ui.currentProjectDirectory,"astrohog-project.json"),JSON.stringify(update.manifest,null,2));
      ui.currentManifest=update.manifest;ui.excludedGroupKeys=update.manifest.excludedGroupKeys.slice();
      ui.inputFiles=update.manifest.frames.map(f=>f.path);installSourceLocations(update.manifest);ui.refreshFrameTabs();
      ui.run_Button.enabled=includedIntegrationJobs(update.manifest).every(j=>isRunnableJobStatus(j.status));
      if(release)release();
      ui.status_Label.text="Plan saved. "+paths.length+" light(s) excluded. Originals kept.";
      return true;
   }

   PipelineDialog.prototype.reviewSubframes=function(ids,failures,prestack,draft,later){
      if(!this.currentManifest)return false;
      const all=this.currentManifest.integrationPlan.filter(j=>j.lightPaths.length&&(!ids||ids.indexOf(j.jobId)>=0));
      const jobs=all.map(function(j){
         const items=reviewFrameRows(j,failures&&failures[j.jobId]);
         return {jobId:j.jobId,rows:ids?items.filter(r=>r.reason):items};
      }).filter(j=>j.rows.length);
      if(!jobs.length)return false;
      const ui=this,dlg=new Dialog;dlg.windowTitle="AstroHog — Blink";
      const small=compactUI,choices=draft?draft.choices:new Map(),pool=new Map(),items=[].concat.apply([],jobs.map(j=>j.rows));
      const timed=!!(!(draft&&draft.parked)&&ids&&!ui.tryFlagged_CheckBox.checked&&ui.proceedBad_CheckBox.checked&&(prestack||(!failures&&all.every(j=>j.executionStatus==="QUALITY_EXCLUDED"))));
      const help=new Label(dlg),groups=new ComboBox(dlg),preview=new WebView(dlg),detail=new TextBox(dlg),counter=new Label(dlg);
      const combined=ids&&jobs.length>1;
      if(combined){
         jobs.forEach(j=>j.rows.forEach(row=>row.group=j.jobId));
         groups.addItem("All flagged lights • "+jobs.length+" groups • "+items.length+" frames");
      }else jobs.forEach(j=>groups.addItem(j.jobId+" ("+j.rows.length+" lights)"));
      preview.minHeight=small?150:360;preview.minWidth=small?280:520;
      detail.readOnly=true;detail.minHeight=small?56:78;detail.maxHeight=small?74:98;
      const list=new TreeBox(dlg);
      list.numberOfColumns=2;list.headerVisible=true;list.multipleSelection=false;list.rootDecoration=false;
      list.setHeaderText(0,"Frame");list.setHeaderText(1,"Decision");
      list.minWidth=small?183:316;list.setColumnWidth(0,small?99:213);list.setColumnWidth(1,small?75:94);
      const timer=new Timer;timer.period=1;timer.periodic=true;
      let rows=[],nodes=[],index=0,active=0,syncing=false,busy=false,finished=false,paused=false,deadline=0;
      let response=false,stream=false,paintAfter=0,parkAt=0;
      if(draft&&draft.paused)paused=true;
      function park(){
         if(!later||busy||finished)return;
         draft.paused=paused;draft.index=index;draft.parked=true;
         response={defer:true};finished=true;timer.stop();dlg.done(StdDialogCode_Ok);
      }
      function button(text,action){const b=new PushButton(dlg);b.text=text;b.onClick=action;return b;}
      const prev=button("← Previous",()=>go(index-1,true)),next=button("Next →",()=>go(index+1,true));
      const keep=button("Keep",()=>mark("keep")),exclude=button("Remove from plan",()=>mark("exclude"));
      exclude.toolTip="Apply saves the exclusion in the plan. Your original file stays on disk.";
      const apply=button(ids?"Apply & Resume":"Apply changes",()=>finish(false));
      const cancel=button("Close",function(){
         if(busy)return;
         busy=true;
         try{
            if(!choices.size||(new MessageBox("Discard pending decisions? Unchanged registered lights remain eligible.",SCRIPT_NAME,StdIcon_Question,StdButton_Yes,StdButton_No)).execute()===StdButton_Yes){
               finished=true;timer.stop();dlg.done(StdDialogCode_Cancel);
            }else resetClock();
         }finally{busy=false;}
      });
      const deferButton=button("Later",park);deferButton.visible=!!later;
      const pause=button("Pause",function(){paused=!paused;resetClock();});
      pause.visible=timed;
      const grid=new CheckBox(dlg);grid.text="Grid";grid.checked=true;
      const original=new CheckBox(dlg);original.text="Original FITS";original.checked=false;
      const jump=button("Next area",function(){
         const r=rows[index];if(!r||!r.cells.length)return;
         active=(active+1)%r.cells.length;go(index,false);
      });
      function hasEdits(){return Array.from(choices.values()).some(a=>a==="exclude");}
      function updateClock(){
         if(later&&(!timed||paused||hasEdits()||draft.parked)){
            pause.enabled=!hasEdits();pause.text=paused?"Resume timer":"Pause";help.text="Review moves to monitor in "+Math.max(0,Math.ceil((parkAt-Date.now())/1000))+" s. Choices retained.";return;
         }
         if(!timed){help.text=ids?"Apply keeps undecided lights. Yellow = current area, orange = other alerts.":"Select a frame to inspect. Changes require Apply.";return;}
         pause.enabled=!hasEdits();pause.text=paused?"Resume timer":"Pause";
         help.text=hasEdits()?"Timer paused for plan edits. Apply manually.":paused?"Timer paused.":Math.max(0,Math.ceil((deadline-Date.now())/1000))+" s • "+(prestack?"Skip undecided lights this run":"Continue without unregistrable groups");
      }
      function resetClock(){deadline=Date.now()+60000;updateClock();}
      preview.onResize=function(){paintAfter=Date.now()+200;};
      timer.onTimeout=function(){
         if(paintAfter&&!finished&&!busy&&Date.now()>=paintAfter){
            paintAfter=0;const limit=deadline;go(index,false);deadline=limit;
         }
         if(finished||busy)return;
         if(later&&Date.now()>=parkAt&&(!timed||paused||hasEdits()||deadline>parkAt)){park();return;}
         if(later)updateClock();
         if(!timed||paused||hasEdits()||(draft&&draft.parked))return;
         updateClock();if(Date.now()>=deadline)finish(true);
      };
      function finish(expired){
         if(finished||busy)return;
         busy=true;
         try{
            const result=blinkDecide(items,choices,expired&&prestack);
            if(draft)draft.parked=false;
            if(!draft&&result.edits.size&&!applyBlinkChoices(ui,result.edits,()=>blinkRelease(pool))){resetClock();return;}
            if(ids&&blinkSession){
               result.kept.forEach(p=>blinkSession.kept.add(reportFrameKey(p)));
               blinkSession.history.push({jobs:jobs.map(j=>j.jobId),timeout:expired,kept:result.kept,skipped:result.skip,planEdits:Array.from(result.edits.entries())});
            }
            // Only a saved edit requires restarting processing. A keep-only
            // review returns to the waiting integration without rebuilding.
            response=result.edits.size?(draft?{applyEdits:function(){
               return applyBlinkChoices(ui,result.edits);
            }}:true):result.skip.length?{skip:result.skip}:false;
            finished=true;timer.stop();dlg.done(StdDialogCode_Ok);
         }catch(e){
            paused=true;updateClock();(new MessageBox(String(e),SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();
         }finally{busy=false;}
      }
      function badge(action){
         return action==="keep"?"✓ Keep":action==="exclude"?"✕ Plan":"—";
      }
      function renderStatus(){
         counter.text=(index+1)+" / "+rows.length+"   •   "+rows.filter(r=>!choices.has(r.path)).length+" undecided";
         prev.enabled=index>0;next.enabled=index+1<rows.length;apply.enabled=choices.size>0;
         syncing=true;
         try{
            const cur=nodes[index];
            if(cur){list.currentNode=cur;cur.selected=true;if(typeof list.scrollIntoView==="function")list.scrollIntoView(cur);}
         }finally{syncing=false;}
      }
      function go(i,changeFrame){
         if(i<0||i>=rows.length||busy||finished)return;
         busy=true;
         try{
            index=i;const r=rows[i],exact=!!r.registered&&!original.checked;
            if(changeFrame){active=0;}
            renderStatus();original.enabled=!!r.registered||original.checked;
            jump.enabled=exact&&r.cells.length>0;grid.enabled=exact||r.cells.length>0;
            detail.text=(r.group?r.group+"  •  ":"")+(exact?"Registered  •  ":"Original  •  ")+r.path+"\n"+(r.reason||"No individual rejection reported.")+
               (!exact&&r.cells.length?"  Grid location is in registered coordinates; original may be rotated.":"");
            const source=exact?r.registered:r.resolved;
            if(stream&&!pool.has(r.path))blinkRelease(pool);
            if(!pool.has(r.path)||pool.get(r.path).source!==source){
               const old=pool.get(r.path);if(old&&old.win&&!old.win.isNull)old.win.forceClose();
               const loaded=blinkLoad({resolved:source});loaded.source=source;pool.set(r.path,loaded);
            }
            const f=pool.get(r.path);if(f.error)throw Error(f.error);
            if(exact&&r.cells.length)detail.text+="\nYellow: "+r.cells[active].join("/")+" ("+(active+1)+" / "+r.cells.length+"). Orange: other flagged cells.";
            const w=Math.min(2050,Math.max(220,preview.width-12)),h=Math.min(1300,Math.max(120,preview.height-12));
            const v=blinkRender(f,w,h),im=f.win.mainView.image;
            const overlay=grid.checked&&grid.enabled?blinkOverlay(v,im.width,im.height,r.cells,active,exact):"";
            preview.setHTML('<!doctype html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#10151b"><div style="position:relative;width:min(100vw,'+(100*v.w/v.h)+'vh);aspect-ratio:'+v.w+'/'+v.h+'"><img style="display:block;width:100%;height:100%" src="'+v.url+'">'+overlay+'</div></body>');
         }catch(e){preview.setHTML("");detail.text+="\nPreview failed: "+String(e);}
         finally{busy=false;resetClock();}
      }
      function mark(action){
         const r=rows[index];if(!r||busy)return;
         choices.set(r.path,action);nodes[index].setText(1,badge(action));
         const i=rows.findIndex((v,k)=>k>index&&!choices.has(v.path));
         const remaining=i>=0?i:rows.findIndex(v=>!choices.has(v.path));
         if(remaining>=0)go(remaining,true);
         else{renderStatus();resetClock();}
      }
      function fill(i){
         if(!jobs[i]||busy)return;
         busy=true;syncing=true;
         try{
            rows=combined?items:jobs[i].rows;list.clear();nodes=[];blinkRelease(pool);stream=false;
            rows.forEach(function(r,k){
               const n=new TreeBoxNode(list),name=displayFileName(r.path),limit=small?10:combined?14:26;
               n.frameIndex=k;n.setText(0,(r.group&&!small?r.group:(k+1))+"  "+(name.length>limit?"…"+name.slice(-limit):name));n.setText(1,badge(choices.get(r.path)));
               if(typeof n.setToolTip==="function")n.setToolTip(0,name);
               nodes.push(n);
            });
            try{
               const files=rows.map(r=>({path:r.path,resolved:r.registered&&!original.checked?r.registered:r.resolved}));
               blinkPreload(files,pool,function(n,total){counter.text="Loading "+n+" / "+total;});
            }catch(e){blinkRelease(pool);stream=true;console.warningln("Blink: loading one full frame at a time. "+String(e));}
         }finally{syncing=false;busy=false;}
         go(draft&&draft.index<rows.length?draft.index:0,true);
      }
      list.onCurrentNodeUpdated=function(node){if(!syncing&&node&&node.frameIndex!==index)go(node.frameIndex,true);};
      grid.onCheck=function(){go(index,false);};original.onCheck=function(){go(index,true);};
      groups.onItemSelected=fill;
      const bar=new HorizontalSizer;bar.spacing=6;bar.add(help,100);if(later)bar.add(deferButton);if(timed)bar.add(pause);
      const nav=new HorizontalSizer;nav.spacing=6;nav.add(prev);nav.add(counter,100);nav.add(next);nav.add(original);nav.add(grid);nav.add(jump);
      const actions=new HorizontalSizer;actions.spacing=6;[keep,exclude,apply,cancel].forEach(b=>actions.add(b));
      dlg.sizer=new VerticalSizer;dlg.sizer.margin=8;dlg.sizer.spacing=6;
      const body=new HorizontalSizer;body.spacing=8;body.add(preview,100);body.add(list);
      dlg.sizer.add(bar);dlg.sizer.add(groups);dlg.sizer.add(body,100);dlg.sizer.add(nav);dlg.sizer.add(detail);dlg.sizer.add(actions);
      dlg.resize(small?755:1320,small?535:840);
      try{fill(0);parkAt=Date.now()+120000;resetClock();timer.start();return dlg.execute()===StdDialogCode_Ok?response:false;}
      finally{finished=true;timer.stop();blinkRelease(pool);}
   };


   PipelineDialog.prototype.offerSubframeReview=function(ids,failures,prestack){
      if(!this.currentManifest){
         (new MessageBox("Load or save a project plan before reviewing subframes.",SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();
         return;
      }
      if(ids&&!this.autoBlink_CheckBox.checked&&!(prestack&&this.proceedBad_CheckBox.checked))return;
      try{return this.reviewSubframes(ids,failures,prestack);}
      catch(e){(new MessageBox("Subframe review could not open: "+String(e),SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();}
   };

   PipelineDialog.prototype.invalidatePlan = function () {
      this.currentManifest = null;
      this.run_Button.enabled = false;
      if(this.relinkSources_Button)this.relinkSources_Button.enabled=false;
      if(this.repairChunk_Button)this.repairChunk_Button.enabled=false;
   };

   function validateSavedProject(manifest) {
      if (!manifest || manifest.generator !== SCRIPT_NAME || manifest.schemaVersion !== PROJECT_SCHEMA_VERSION ||
          !Array.isArray(manifest.frames) || !Array.isArray(manifest.integrationPlan) || !manifest.processing || !manifest.pipeline)
         throw new Error("This file is not a supported AstroHog project.");
      if(manifest.disabledFilters!==undefined && (!Array.isArray(manifest.disabledFilters)||manifest.disabledFilters.some(f=>typeof f!=="string")))
         throw new Error("Invalid saved filter selection.");
      if(manifest.excludedGroupKeys!==undefined && (!Array.isArray(manifest.excludedGroupKeys)||manifest.excludedGroupKeys.some(function(key){return typeof key!=="string";})))
         throw new Error("Invalid saved processing-group selections.");
      manifest.frames.forEach(function (frame) {
         if (!frame || typeof frame.path !== "string" || !Array.isArray(frame.warnings))
            throw new Error("Invalid frame entry in saved project.");
      });
      manifest.integrationPlan.forEach(function (job) {
         if (!job || typeof job.jobId !== "string" || job.outputSubdirectory !== "wbpp/" + safeKey(job.jobId) ||
             !Array.isArray(job.lightPaths) || !job.calibrationInputs)
            throw new Error("Invalid chunk in saved project.");
         [job.lightPaths, job.calibrationInputs.darkPaths, job.calibrationInputs.flatPaths,
            job.calibrationInputs.flatDarkPaths, job.calibrationInputs.biasPaths].forEach(function (paths) {
               if (!Array.isArray(paths) || paths.some(function (path) { return typeof path !== "string"; }))
                  throw new Error("Invalid input paths in saved project.");
            });
      });
      validatedSourceLocations(manifest);
      return manifest;
   }

   function reconcileSavedProject(manifest, directory) {
      let recovered = 0;
      let allComplete = includedIntegrationJobs(manifest).length > 0;
      const useLocalNormalization = manifest.processing.localNormalizationEnabled === true;
      for (let index = 0; index < manifest.integrationPlan.length; ++index) {
         const job = manifest.integrationPlan[index];
         if(!groupIsIncluded(manifest,job)){job.executionStatus="EXCLUDED";continue;}
         console.noteln("<end><cbr>Restoring cached chunk "+(index+1)+" / "+manifest.integrationPlan.length+": "+job.jobId);
         const revision = jobRevisionToken(job, useLocalNormalization);
         const jobDirectory = canonicalPath(directory + "/" + job.outputSubdirectory + "/revisions/" + revision);
         const result = completedJobResult(job, jobDirectory, revision, true);
         if (result) {
            job.processingResult = result;
            job.executionStatus = "COMPLETE";
            ++recovered;
         } else {
            allComplete = false;
         }
      }

      if (allComplete) {
         manifest.processing.state = "COMPLETE";
         if (!manifest.processing.completedUtc)
            manifest.processing.completedUtc = (new Date()).toISOString();
         if (["MOSAIC_PREVIEWS", "WEIGHTED_FILTER_MASTERS", "FILTER_LOCAL_WEIGHTED_MASTERS", "BACKGROUND_MODELING", "OVERLAP_BACKGROUND_MATCHING_AND_EDGE_TAPERING", "FINAL_COMBINATIONS", "FINAL_LINEAR_RGBSHO_MASTERS"].indexOf(manifest.pipeline.completedStage) < 0) {
            manifest.pipeline.completedStage = "PANEL_INTEGRATION";
            manifest.pipeline.nextStage = "PANEL_ASTROMETRY_AND_MOSAIC";
         }
      }
      return { recoveredChunks: recovered, allPanelsComplete: allComplete };
   }

   function projectFolderTextChanged(dialog) {
      if(dialog.currentManifest){
         try {
            const typed=requireAbsoluteFilesystemPath(dialog.project_Edit.text.trim(),"Project folder").replace(/\/+$/,"").toLowerCase();
            const loaded=canonicalPath(dialog.currentProjectDirectory).replace(/\/+$/,"").toLowerCase();
            if(typed===loaded)return;
         } catch(error) {}
      }
      dialog.run_Button.enabled=false;dialog.currentManifest=null;dialog.excludedGroupKeys=[];dialog.disabledFilters=[];dialog.cosmetic_CheckBox.checked=true;dialog.tryFlagged_CheckBox.checked=false;dialog.proceedBad_CheckBox.enabled=true;installSourceLocations(null);
      if(dialog.relinkSources_Button)dialog.relinkSources_Button.enabled=false;
      if(dialog.repairChunk_Button)dialog.repairChunk_Button.enabled=false;
   }

   let activeProjectMoves=[];
   function moveOwnedPath(value,from,to){
      if(typeof value!=="string"||!isAbsoluteFilesystemPath(value.replace(/\\/g,"/")))return value;
      const p=canonicalPath(value),key=p.toLowerCase(),root=from.toLowerCase();
      if(key===root)return to;
      if(key.indexOf(root+"/")!==0)return value;
      return to+p.substring(from.length);
   }
   function moveOutputRecord(value,from,to){
      if(Array.isArray(value))return value.map(v=>moveOutputRecord(v,from,to));
      if(value&&typeof value==="object"){
         const result={};Object.keys(value).forEach(k=>{result[k]=moveOutputRecord(value[k],from,to);});return result;
      }
      return moveOwnedPath(value,from,to);
   }
   function relocatedCompletedState(state,project){
      let result=state;
      activeProjectMoves.forEach(function(m){
         if(samePath(m.to,project))result=moveOutputRecord(result,m.from,m.to);
      });
      return result;
   }
   function restoreMovedProject(manifest,from,to){
      const next=JSON.parse(JSON.stringify(manifest)), locations=validatedSourceLocations(manifest);
      // Sources retain their saved identities, including the path-based revision keys.
      // Only rebind a source that existed under the moved folder and can be verified.
      const oldParent=parentDirectory(from),newParent=parentDirectory(to);
      const siblingMove=displayFileName(from).toLowerCase()===displayFileName(to).toLowerCase()&&
         oldParent!=="/"&&!/^[A-Za-z]:\/$/.test(oldParent)&&!samePath(oldParent,newParent);
      const candidates=[];
      sourceInputPaths(manifest).forEach(function(p){
         const physical=locations[reportFrameKey(p)]||p;
         if(File.exists(physical))return;
         const direct=moveOwnedPath(physical,from,to);
         if(!samePath(direct,physical)&&File.exists(direct))candidates.push(direct);
         else if(siblingMove){
            const sibling=moveOwnedPath(physical,oldParent,newParent);
            if(!samePath(sibling,physical)&&File.exists(sibling))candidates.push(sibling);
         }
      });
      const relink=proposeSourceRelocation(manifest,candidates,metadataFromFile,p=>File.exists(p));
      next.sourceFileLocations=relink.locations;
      if(next.sourceRoots)next.sourceRoots=next.sourceRoots.map(p=>moveOwnedPath(p,from,to));
      next.projectDirectory=to;
      next.projectMoveHistory=(next.projectMoveHistory||[]).filter(m=>m&&typeof m.from==="string"&&typeof m.to==="string")
         .map(m=>({from:m.from,to:moveOwnedPath(m.to,from,to)}));
      next.projectMoveHistory.push({from:from,to:to});
      next.integrationPlan.forEach(function(j){
         if(j.processingResult)j.processingResult=moveOutputRecord(j.processingResult,from,to);
         if(j.priorMasterPath)j.priorMasterPath=moveOwnedPath(j.priorMasterPath,from,to);
      });
      if(next.mosaic)next.mosaic=moveOutputRecord(next.mosaic,from,to);
      next.processing=moveOutputRecord(next.processing,from,to);
      console.noteln("Moved project restored: "+relink.matches.length+" verified source relink(s); "+relink.issues.length+" source(s) still missing. Use Relink Moved Source Folder for separately moved inputs.");
      return validateSavedProject(next);
   }

   function offerIsolatedByDefault(options){
      // Beta 59 wrote false even when the user had never chosen a preference.
      return !(options && options.isolatedPanelPreferenceVersion===1 && options.allowIsolatedPanels===false);
   }

   PipelineDialog.prototype.activateSavedProject = function (manifest, directory) {
      const canonicalDirectory = requireAbsoluteFilesystemPath(directory, "Project folder");
      if (!File.directoryExists(canonicalDirectory))
         throw new Error("The selected AstroHog project folder does not exist: " + canonicalDirectory);
      if (manifest.projectDirectory) {
         const savedDirectory = requireAbsoluteFilesystemPath(manifest.projectDirectory, "Saved project folder").replace(/\/+$/, "");
         if (savedDirectory.toLowerCase() !== canonicalDirectory.replace(/\/+$/, "").toLowerCase())
         {
            const confirmed=(new MessageBox("Did you move this AstroHog project folder?\n\nPrevious: "+savedDirectory+
               "\nCurrent: "+canonicalDirectory+"\n\nYes updates the saved paths in this copy of the project. Source files are not moved.",
               SCRIPT_NAME,StdIcon_Question,StdButton_No,StdButton_Yes)).execute();
            if(confirmed!==StdButton_Yes)return false;
            const moved=restoreMovedProject(manifest,savedDirectory,canonicalDirectory.replace(/\/+$/,""));
            saveJson(projectOutputPath(canonicalDirectory,"astrohog-project.before-move.json"),manifest);
            manifest=moved;
         }
      }
      manifest.integrationPlan.forEach(function (job) {
         if (job.processingResult && job.processingResult.jobDirectory &&
             canonicalPath(job.processingResult.jobDirectory).indexOf(canonicalDirectory + "/wbpp/") !== 0)
            throw new Error("The saved project refers to a different output folder. Open the original project; relocation is not supported yet.");
      });
      activeProjectMoves=(manifest.projectMoveHistory||[]).filter(m=>m&&isAbsoluteFilesystemPath(m.from)&&isAbsoluteFilesystemPath(m.to)&&samePath(m.to,canonicalDirectory));
      installSourceLocations(manifest);
      const recovery = reconcileSavedProject(manifest, canonicalDirectory);

      this.disabledFilters=(manifest.disabledFilters||[]).slice();this.excludedGroupKeys=(manifest.excludedGroupKeys||[]).slice();
      this.inputFiles = manifest.frames.map(function (frame) { return frame.path; });
      this.rootFolders = manifest.sourceRoots || [];
      this.forcedTypes = {};
      this.frameCache = {};
      this.scanErrors = {};
      for (let index = 0; index < manifest.frames.length; ++index) {
         const frame = manifest.frames[index];
         this.frameCache[frame.path.toLowerCase()] = frame;
         if (frame.frameTypeSource === "USER")
            this.forcedTypes[frame.path.toLowerCase()] = importAssignment(frame);
      }
      this.cosmetic_CheckBox.checked=manifest.processing.cosmeticCorrection!==false;
      this.tryFlagged_CheckBox.checked=manifest.processing.tryFlagged===true;
      this.proceedBad_CheckBox.enabled=!this.tryFlagged_CheckBox.checked;
      this.localNormalization_CheckBox.checked = manifest.processing.localNormalizationEnabled === true;
      // Older projects defaulted to cleanup. Require an explicit choice on every load.
      this.cleanup_CheckBox.checked = false;
      this.previewMosaics_CheckBox.checked = Boolean(manifest.mosaicOptions && manifest.mosaicOptions.generatePreviews === true);
      this.uncropped_CheckBox.checked=!!(manifest.mosaicOptions&&manifest.mosaicOptions.openUncropped===true);
      this.autoOpen_CheckBox.checked=(!manifest.mosaicOptions||manifest.mosaicOptions.autoOpen!==false);
      this.continueUnsolved_CheckBox.checked=!(manifest.mosaicOptions && manifest.mosaicOptions.continueUnsolved===false);
      this.allowIsolated_CheckBox.checked=offerIsolatedByDefault(manifest.mosaicOptions);
      this.coverageMaps_CheckBox.checked = (!manifest.mosaicOptions || manifest.mosaicOptions.generateDiagnosticMaps !== false);
      if(this.rotateCrop_CheckBox)this.rotateCrop_CheckBox.checked=!(manifest.mosaicOptions&&manifest.mosaicOptions.optimizeCropRotation===false);
      if(this.gradientMono_CheckBox)this.gradientMono_CheckBox.checked=!!(manifest.mosaicOptions && manifest.mosaicOptions.gradientMono === true);
      this.gradientColor_CheckBox.checked=(!manifest.mosaicOptions || manifest.mosaicOptions.gradientColor !== false);
      const migrationNotes=[];
      if(!manifest.processing.betaStoragePolicy)migrationNotes.push("Cleanup now occurs after all final outputs succeed; intermediate files are retained on failure and peak disk use may increase.");
      if(manifest.mosaicOptions&&manifest.mosaicOptions.generatePreviews===true)migrationNotes.push("Saved coverage previews remain enabled under Developer tools; disable them for faster normal runs.");
      this.betaMigration_Label.text=migrationNotes.join(" ");this.betaMigration_Label.visible=migrationNotes.length>0;
      if(this.gradientDegree_SpinBox)this.gradientDegree_SpinBox.value=manifest.mosaicOptions&&Number.isInteger(manifest.mosaicOptions.gradientDegree)?Math.max(1,Math.min(4,manifest.mosaicOptions.gradientDegree)):1;
      this.discardProjections_CheckBox.checked = false;
      this.currentProjectDirectory = canonicalDirectory;
      this.currentManifest = manifest;
      this.currentManifest.projectDirectory = canonicalDirectory;
      this.relinkSources_Button.enabled=true;
      this.repairChunk_Button.enabled=true;
      this.refreshFrameTabs();

      this.run_Button.enabled = includedIntegrationJobs(manifest).length > 0 && includedIntegrationJobs(manifest).every(function (job) {
         return isRunnableJobStatus(job.status);
      });

      // Persist recovered state so an accidentally stale/rebuilt manifest is
      // repaired from deterministic job-state files on disk.
      saveJson(projectOutputPath(canonicalDirectory, "astrohog-project.json"), manifest);

      this.status_Label.text =
         "<b>Project resumed:</b> " + canonicalDirectory + "<br/>" +
         String(recovery.recoveredChunks) + " / " + String(manifest.integrationPlan.length) +
         " completed chunk(s) recovered from disk." +
         (recovery.allPanelsComplete ? " Mosaic construction is available." : " Processing can resume from the first incomplete chunk.");
      return recovery;
   };

   function configureChunkIntegrationRepair(manifest,jobId,restoreStandard,qualityOnly) {
      const next=JSON.parse(JSON.stringify(manifest));
      const job=next.integrationPlan.filter(function(item){return item.jobId===jobId;})[0];
      if(!job || job.lightPaths.length<3)throw new Error("Select an integration chunk with at least three lights.");
      if(restoreStandard){delete job.integrationRepairRecipe;delete job.localNormalizationOverride;}
      else if(qualityOnly){job.integrationRepairRecipe="PRESTACK_QUALITY_RECHECK_1";delete job.localNormalizationOverride;}
      else {job.integrationRepairRecipe="PROFILE_REFERENCE_LN_REJECTION_COMPARE_1";job.localNormalizationOverride=false;}
      if(job.processingResult)job.priorMasterPath=job.processingResult.masterPath;
      delete job.processingResult;job.executionStatus="PENDING";
      next.processing.state="PLANNED";
      return next;
   }

   function pendingAstrometryQualityRecheck(manifest,jobId){
      if(!jobId)return null;
      const job=includedIntegrationJobs(manifest).find(j=>j.jobId===jobId);
      if(!job||job.lightPaths.length<4||job.integrationRepairRecipe||!job.processingResult||job.processingResult.status!=="COMPLETE")return null;
      return job;
   }

   PipelineDialog.prototype.offerAstrometryQualityRecheck=function(jobId){
      const job=pendingAstrometryQualityRecheck(this.currentManifest,jobId);
      if(!job)return false;
      const answer=(new MessageBox(
         job.jobId+" could not be plate solved after retries. Rebuild only this panel ("+job.lightPaths.length+
         " lights) and check focus and obstructions before stacking?\n\nOther compatible panel masters will be reused.",
         SCRIPT_NAME,StdIcon_Question,StdButton_No,StdButton_Yes)).execute();
      if(answer!==StdButton_Yes)return false;
      try{
         const next=configureChunkIntegrationRepair(this.currentManifest,job.jobId,false,true);
         const path=projectOutputPath(this.currentProjectDirectory,"astrohog-project.json");
         saveJson(projectOutputPath(this.currentProjectDirectory,"astrohog-project.before-integration-repair.json"),this.currentManifest);
         betaSafeLogWrite(path,JSON.stringify(next,null,2));
         this.currentManifest=next;
         this.status_Label.text="Rechecking "+job.jobId+" before restacking.";
         return true;
      }catch(e){
         (new MessageBox("Could not prepare the panel recheck: "+e,SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();
         return false;
      }
   };

   PipelineDialog.prototype.prepareChunkIntegrationRepair = function () {
      if(!this.currentManifest)return;
      const jobs=this.currentManifest.integrationPlan.filter(function(job){return job.lightPaths.length>=3;});
      if(!jobs.length)return;
      const chooser=new Dialog;
      chooser.windowTitle="Rebuild one chunk with integration checks";
      const label=new Label(chooser);label.wordWrapping=true;
      label.text="Select a chunk to rebuild with a star-shape reference and global normalization. Three controlled integrations will compare LocalNormalization and rejection. Other completed chunks remain reusable. This is a diagnostic test; the brightness mismatch is not yet verified as fixed.";
      const combo=new ComboBox(chooser);
      jobs.forEach(function(job){combo.addItem(job.jobId+" ("+job.lightPaths.length+" lights)");});
      let suggested="";
      try{const st=readJson(projectOutputPath(this.currentProjectDirectory,"mosaic/mosaic-state.json"));
         const f=(st.photometryFailures||[])[0]||st.photometryFailure;suggested=f && (f.isolatedJobs||[])[0]||"";}catch(e){}
      const defaultIndex=jobs.map(function(job){return job.jobId;}).indexOf(suggested);combo.currentItem=Math.max(0,defaultIndex);
      const mode=new ComboBox(chooser);mode.addItem("Rebuild with integration comparisons (diagnostic)");mode.addItem("Restore standard processing and reuse its original cache");mode.addItem("Recheck focus and obstruction with standard integration");
      const apply=new PushButton(chooser);apply.text="Prepare";apply.onClick=function(){chooser.done(StdDialogCode_Ok);};
      const cancel=new PushButton(chooser);cancel.text="Cancel";cancel.onClick=function(){chooser.done(StdDialogCode_Cancel);};
      const buttons=new HorizontalSizer;buttons.addStretch();buttons.add(apply);buttons.add(cancel);
      chooser.sizer=new VerticalSizer;chooser.sizer.margin=12;chooser.sizer.spacing=8;chooser.sizer.add(label);chooser.sizer.add(combo);chooser.sizer.add(mode);chooser.sizer.add(buttons);
      chooser.minWidth=650;chooser.adjustToContents();
      if(chooser.execute()!==StdDialogCode_Ok)return;
      try {
         const selected=jobs[combo.currentItem];
         const next=configureChunkIntegrationRepair(this.currentManifest,selected.jobId,mode.currentItem===1,mode.currentItem===2);
         saveJson(projectOutputPath(this.currentProjectDirectory,"astrohog-project.before-integration-repair.json"),this.currentManifest);
         saveJson(projectOutputPath(this.currentProjectDirectory,"astrohog-project.json"),next);
         this.currentManifest=next;
         this.status_Label.text=(mode.currentItem===1?"Restored standard processing: ":"Prepared targeted rebuild: ")+selected.jobId+". Click Run Pipeline; other cached stacks remain reusable.";
         this.run_Button.enabled=true;
      }catch(error){(new MessageBox(String(error),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
   };

   PipelineDialog.prototype.relinkSourceFolder = function () {
      if(!this.currentManifest || !this.currentProjectDirectory) {
         (new MessageBox("Load a saved project first.",SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();return;
      }
      const chooser=new GetDirectoryDialog;
      chooser.caption="Select the new parent folder containing the unchanged original exposures (recursive)";
      if(!chooser.execute())return;
      const root=requireAbsoluteFilesystemPath(chooser.directoryPath,"New source folder");
      this.enabled=false;processEvents();
      try {
         const candidates=[];discoverFiles(root,candidates);
         const proposal=proposeSourceRelocation(this.currentManifest,candidates,metadataFromFile,function(path){return File.exists(canonicalPath(path));});
         if(!proposal.missing){(new MessageBox("All saved source files are already available. No paths need relinking.",SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();return;}
         const details=proposal.issues.slice(0,8).map(function(issue){return displayFileName(issue.source)+": "+issue.reason;}).join("\n");
         if(!proposal.matches.length){(new MessageBox("No verified matches found for "+proposal.missing+" missing sources.\n\n"+details,SCRIPT_NAME,StdIcon_Warning,StdButton_Ok)).execute();return;}
         const preview=proposal.matches.slice(0,4).map(function(match){return displayFileName(match.source);}).join("\n");
         const answer=(new MessageBox("Relink "+proposal.matches.length+" verified sources?\n"+proposal.issues.length+" sources will remain unresolved.\nNew parent folder: "+root+"\n\n"+preview+
            (proposal.matches.length>4?"\n…":"")+"\n\nCompleted integrations and cache identities stay unchanged. This requires the same original file contents.\n\n"+details,
            SCRIPT_NAME,StdIcon_Question,StdButton_Yes,StdButton_No)).execute();
         if(answer!==StdButton_Yes)return;
         const next=JSON.parse(JSON.stringify(this.currentManifest));
         next.sourceFileLocations=proposal.locations;
         next.sourceRelinkHistory=next.sourceRelinkHistory || [];
         next.sourceRelinkHistory.push({utc:(new Date()).toISOString(),newRoot:root,relinked:proposal.matches.length,unresolved:proposal.issues});
         validatedSourceLocations(next);
         const backup=projectOutputPath(this.currentProjectDirectory,"astrohog-project.before-relink.json");
         saveJson(backup,this.currentManifest);
         saveJson(projectOutputPath(this.currentProjectDirectory,"astrohog-project.json"),next);
         this.currentManifest=next;installSourceLocations(next);
         this.refreshFrameTabs();
         this.status_Label.text="Relinked "+proposal.matches.length+" source files; "+proposal.issues.length+" unresolved. Completed integrations remain reusable.";
         console.noteln("<end><cbr>Source folder relink: "+root+"; "+proposal.matches.length+" verified matches; "+proposal.issues.length+" unresolved.");
         proposal.matches.forEach(function(match){console.noteln("<end><cbr>Source location: "+match.source+" → "+match.target);});
         proposal.issues.forEach(function(issue){console.warningln("<end><cbr>Source still unresolved: "+issue.source+"; "+issue.reason);});
      } catch(error){(new MessageBox(String(error),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}
      finally {this.enabled=true;processEvents();}
   };

   PipelineDialog.prototype.loadProjectDirectory = function (directory, announce) {
      const canonicalDirectory = requireAbsoluteFilesystemPath(directory, "Project folder");
      const path = projectOutputPath(canonicalDirectory, "astrohog-project.json");
      console.noteln("<end><cbr>Looking for saved AstroHog plan: "+path);
      if (!File.exists(path))return false;
      console.noteln("<end><cbr>Saved plan found; reading frame library and processing state.");
      const manifest = validateSavedProject(readJson(path));
      if(this.activateSavedProject(manifest, canonicalDirectory)===false){this.status_Label.text="Project move canceled. The saved project was not changed.";return null;}
      this.project_Edit.text=canonicalDirectory;
      if (announce)
         console.noteln("<end><cbr>Resumed AstroHog project: " + path);
      return true;
   };

   PipelineDialog.prototype.loadProject = function () {
      const chooser = new OpenFileDialog;
      chooser.multipleSelections = false;
      chooser.caption = "Load astrohog-project.json";
      chooser.filters = [["AstroHog project", "*.json"]];
      if (!chooser.execute()) return;
      try {
         const path = requireAbsoluteFilesystemPath(chooser.fileName, "Project manifest");
         const directory = requireAbsoluteFilesystemPath(parentDirectory(path), "Project folder");
         this.project_Edit.text = directory;
         const manifest = validateSavedProject(readJson(path));
         this.activateSavedProject(manifest, directory);
      } catch (error) {
         (new MessageBox(String(error), SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
      }
   };

   function updateMosaicRunReport(logPath, state, error, steps) {
      const reportPath=betaSummaryPath(logPath);
      const report=fileExists(reportPath) ? readJson(reportPath) : {schemaVersion:1,generatorVersion:SCRIPT_VERSION,runLogPath:logPath,chunks:[]};
      if(report.chunks.length) report.preprocessingState="COMPLETE";
      if(steps)report.mosaicSteps=steps;
      report.mosaicState=state;
      report.state=state;
      report.mosaicUpdatedUtc=(new Date()).toISOString();
      if(betaRun){report.runId=betaRun.runId;report.totalRunElapsedMilliseconds=Date.now()-betaRun.startedAt;
         if(betaRun.mosaicStartedAt)report.mosaicElapsedMilliseconds=Date.now()-betaRun.mosaicStartedAt;}
      if(error)report.mosaicError=String(error);else delete report.mosaicError;
      checkpointRunReport(reportPath,report);
   }

   PipelineDialog.prototype.runMosaics = function (existingLogPath,shared) {
      const scale = Number(this.scale_Edit.text.trim());
      if (!isFinite(scale) || scale < 0) {
         if(shared)shared.failJob(-1,"Invalid image scale");
         (new MessageBox("Enter a positive image scale override, or 0 for automatic detection.", SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
         return;
      }
      if (!this.currentManifest) return;
      const options = {
         cleanupWorkingImages: this.cleanup_CheckBox.checked,
         discardProjected: false,
         generatePreviews: this.previewMosaics_CheckBox.checked,
         isolatedPanelPreferenceVersion:1,allowIsolatedPanels:this.allowIsolated_CheckBox.checked,
         continueUnsolved:this.continueUnsolved_CheckBox.checked, generateDiagnosticMaps: this.coverageMaps_CheckBox.checked,
         openUncropped:this.uncropped_CheckBox.checked,autoOpen:this.autoOpen_CheckBox.checked,
         optimizeCropRotation:this.rotateCrop_CheckBox.checked,
         gradientMono:this.gradientMono_CheckBox.checked,
         gradientColor:this.gradientColor_CheckBox.checked,
         gradientDegree:this.gradientDegree_SpinBox.value
      };
      const mosaicJobs=mosaicProgressJobs(this.currentManifest,options);
      const monitor = shared || new ProcessingProgressDialog(mosaicJobs);
      monitor.title_Label.text="<b>AstroHog processing plan — mosaic assembly</b>";
      monitor.jobs_Tree.setHeaderText(0,shared?"Chunk / mosaic step":"Step");monitor.jobs_Tree.setHeaderText(1,"Inputs");
      const rowIndices=mosaicJobs.map(j=>monitor.jobs.findIndex(k=>k.progressKind && k.jobId===j.jobId));
      monitor.jobs.forEach(function(job,index){if(job.progressKind){monitor.jobNodes[index].setText(0,job.label);
         if(rowIndices.indexOf(index)<0){monitor.jobNodes[index].setText(2,"SKIPPED");monitor.completedJobs++;}}});
      monitor.jobs_Tree.setColumnWidth(0,300);
      const started = (new Date()).getTime();
      this.enabled = false;
      console.show();
      let logPath = "";
      const continuingOneClickLog = typeof existingLogPath === "string" && existingLogPath.length > 0;
      try {
         if (continuingOneClickLog) {
            logPath = assertProjectOutputPath(this.currentProjectDirectory, existingLogPath);
            if (!runLogCaptureActive || canonicalPath(activeRunLogPath).toLowerCase() !== canonicalPath(logPath).toLowerCase())
               throw new Error("The one-click run log is no longer active; refusing to split the run across log files: " + logPath);
            console.noteln("<end><cbr>Continuing persistent run log (.log text file): " + logPath);
            checkpointRunLog();
         } else {
            logPath = beginRunLog(this.currentProjectDirectory);
            betaRun.settings=betaSettings(this);
            writeRunBanner();
            console.noteln("<end><cbr>Persistent run log (.log text file): " + logPath);
            checkpointRunLog();
         }
      } catch (logError) {
         monitor.failJob(-1,String(logError));
         this.enabled = true;
         (new MessageBox(String(logError), SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
         return;
      }
      console.warningln("<end><cbr>Final-master mode: same-filter stellar scaling + bounded overlap background matching + approximate inverse-variance panel weights + common color footprints. " +
         "Panels are accumulated sequentially to reduce PixInsight swap pressure. " +
         (options.generatePreviews ? "Diagnostic coverage previews enabled. " : "Diagnostic coverage previews disabled for speed. ") +
         (options.generateDiagnosticMaps ? "Coverage and weightsum maps enabled. " : "Coverage and weightsum maps disabled for speed. ") +
         "AstroHog permanent files remain under the selected project folder; PixInsight core swap storage is controlled separately in Edit > Global Preferences > Directories and Network.");
      betaSetState("MOSAIC_RUNNING");
      if(!shared)monitor.startMonitoring();
      const self = this;
      if(betaRun)betaRun.mosaicStartedAt=started;
      const tracker=new MosaicStepTracker(mosaicJobs,monitor,function(entries){updateMosaicRunReport(logPath,"MOSAIC_RUNNING",null,entries);});
      try {
         perfStart(this);
         this.currentManifest.mosaicOptions=options;
         saveJson(projectOutputPath(this.currentProjectDirectory,"astrohog-project.json"),this.currentManifest);
         updateMosaicRunReport(logPath,"MOSAIC_RUNNING");
         const result = runMosaicStage(this.currentManifest, this.currentProjectDirectory, scale,
            options, function (detail,event) {
               self.status_Label.text = detail;
               if(event&&event.failed)tracker.fail(event.error,true);else tracker.update(detail,event);
               console.noteln("<end><cbr>" + detail);
               checkpointRunLog();
            },tracker);
         if (!result || result.status !== "COMPLETE")
            throw new Error("The master set is incomplete for the included filters.");
         tracker.update("Verifying all final masters before cleanup",{stage:"VERIFY_OUTPUTS",current:0,total:result.filters.length+result.colorMasters.length,reused:false});
         betaVerifyFinalOutputs(result,this.currentProjectDirectory,this.currentManifest);
         tracker.update("Final outputs verified; saving project",{stage:"FINALIZE_PROJECT",current:0,total:0,reused:false});
         // Legacy output retirement is deferred; only the validated cleanup plan may delete files.
         this.currentManifest.generatorVersion = SCRIPT_VERSION;
         this.currentManifest.processing.cleanupWorkingImages = this.cleanup_CheckBox.checked;
         this.currentManifest.processing.cleanupAfterSuccess=this.cleanup_CheckBox.checked;
         this.currentManifest.processing.betaStoragePolicy="AFTER_VERIFIED_FINAL_SUCCESS_1";
         this.currentManifest.mosaic = result;
         this.currentManifest.mosaicOptions = options;
         this.currentManifest.mosaic.runLogPath = logPath;
         this.currentManifest.pipeline.completedStage = "FINAL_LINEAR_RGBSHO_MASTERS";
         this.currentManifest.pipeline.nextStage = "OPTIONAL_COLOR_CALIBRATION_AND_STRETCH";
         saveJson(projectOutputPath(this.currentProjectDirectory, "astrohog-project.json"), this.currentManifest);
         tracker.update("Cleanup after verified successful output",{stage:"CLEANUP",current:0,total:0,reused:false});
         monitor.stop_Button.enabled=false;
         if((result.omittedUnsolvedPanels||[]).length){if(betaRun)betaRun.cleanup={state:"DISABLED",retained:"Unsolved panels pending retry"};}
         else if(this.cleanup_CheckBox.checked)betaCleanupAfterSuccess(this.currentManifest,result,this.currentProjectDirectory);
         else if(betaRun)betaRun.cleanup={state:"DISABLED",retained:"All recorded working images retained by user setting"};
         openFinalMasters(result.filters.concat(result.colorMasters||[],options.generateDiagnosticMaps?mapOutputs(result.filters,"WeightSum"):[],options.openUncropped?uncroppedDisplayItems(result.filters):[]),function(index,total,item){
            tracker.update("Opening "+(item.label||masterLightId(item.filter)),{stage:"OPEN_OUTPUTS",current:index,total:total,reused:false});
         },options.autoOpen!==false,this.currentProjectDirectory);
         tracker.finish();
         monitor.finishMonitoring(true);
         const omissions=(result.omittedUnsolvedPanels||[]).concat(result.omittedPhotometryPanels||[]);
         const skippedCount=blinkSession?blinkSession.history.reduce((total,h)=>total+h.skipped.length,0):0;
         if(blinkSession){
            if(skippedCount)console.warningln("Blink skipped "+skippedCount+" undecided light(s) for this run. Original files and planned inputs retained.");
         }
         const unfinishedGradients=(result.colorMasters||[]).filter(c=>c.gradientState==="FAILED"||c.gradientState==="DEFERRED");
         const finalState=skippedCount || omissions.length || unfinishedGradients.length || betaRun&&((betaRun.openWarnings||[]).length||(betaRun.cleanup&&betaRun.cleanup.failures&&betaRun.cleanup.failures.length))?"COMPLETE_WITH_WARNINGS":"COMPLETE";
         updateMosaicRunReport(logPath,finalState);betaSetState(finalState);
         let acquisitionReportWritten=false;
         try {writeFinalAcquisitionReport(this.currentManifest,result,this.currentProjectDirectory);acquisitionReportWritten=true;}
         catch(reportError){
            if(betaRun)betaRun.finalAcquisitionReportError=betaError(reportError);
            console.warningln("<end><cbr>Masters are complete, but the final acquisition report could not be written: "+reportError);
            try {updateMosaicRunReport(logPath,"COMPLETE_WITH_WARNINGS");}catch(summaryError){console.warningln("<end><cbr>Could not update report warning in the internal summary: "+summaryError);}
            betaSetState("COMPLETE_WITH_WARNINGS");
         }
         this.status_Label.text = "Masters ready under masters/. "+(skippedCount?"Blink skipped "+skippedCount+" light(s) for this run only. ":"")+(unfinishedGradients.length?"Uncorrected composites saved: "+unfinishedGradients.map(c=>c.filter).join(", ")+". ":"")+(omissions.length?"Omitted panels: "+omissions.map(p=>p.jobId).join(", ")+". ":"")+(betaRun&&betaRun.displayDeferred?betaRun.displayDeferred+" windows deferred for RAM; see logs/AstroHog-output-index.json. ":"")+(betaRun&&betaRun.openWarnings&&betaRun.openWarnings.length?betaRun.openWarnings.length+" saved outputs could not be opened; see log. ":"")+(acquisitionReportWritten?"Final report: logs/AstroHog-final-report.json. ":"Final report failed; see support log. ")+"Private log: logs/AstroHog-latest.log";
         const totalTime=Date.now()-monitor.startedAt,assemblyTime=Date.now()-started;
         const dialogTime=((betaRun&&betaRun.reviewQueue)||[]).reduce((v,r)=>v+r.dialogMs,0);
         if(betaRun)betaRun.monitorTiming={elapsedMs:totalTime,mosaicMs:assemblyTime,reviewDialogMs:dialogTime};
         const timing="Total "+formatDuration(totalTime)+" • Mosaic "+formatDuration(assemblyTime)+" • Review dialogs "+formatDuration(dialogTime);
         monitor.elapsed_Label.text=timing;
         this.status_Label.text=timing+"<br/>"+this.status_Label.text;
         console.noteln("<end><cbr><b>"+timing+"</b>");
      } catch (error) {
         if(error.partialFilters)tracker.finish();
         tracker.fail(error);
         try { updateMosaicRunReport(logPath,betaOutcome(error),error);betaSetState(betaOutcome(error),error); }
         catch(reportError){console.warningln("<end><cbr>Cannot update mosaic run summary: "+reportError);}
         if(error.partialFilters && error.partialFilters.length && !betaCancelRequested){
            try{
               const partial=error.partialFilters.map(f=>Object.assign({},f,{label:"Uncropped_"+f.filter,isUncropped:true,reused:true}));
               openFinalMasters(partial.concat(options.generateDiagnosticMaps?mapOutputs(error.partialFilters,"WeightSum"):[]),null,options.autoOpen!==false,this.currentProjectDirectory);
            }catch(displayError){console.warningln("Partial masters retained; display failed: "+displayError);}
         }
         this.status_Label.text = "Mosaic stage stopped: " + String(error);
         console.criticalln("<end><cbr>*** Mosaic stage stopped: " + error);
         endRunLog();
         const reviewIds=(error.reviewJobIds||[]).filter(id=>this.currentManifest.integrationPlan.some(j=>j.jobId===id&&reviewFrameRows(j).some(r=>r.reason)));
         const failed=betaOutcome(error)==="FAILED";
         const reviewed=failed && reviewIds.length && this.autoBlink_CheckBox.checked;
         if(reviewed && this.offerSubframeReview(reviewIds)){
            this.blinkResume=true;monitor.hide();
         }else if(failed && this.offerAstrometryQualityRecheck(error.astrometricRepairJobId)){
            this.blinkResume=true;monitor.hide();
         }else if(!reviewed) (new MessageBox(String(error) + "\n\nSolved panels and completed mosaic products were retained.\nUse Export support report for public issues.\nPrivate log: " + logPath,
            SCRIPT_NAME, StdIcon_Error, StdButton_Ok)).execute();
      } finally {
         endRunLog();
         this.enabled = true;
      }
   };
   // ---- end AstroHogMosaicStage.jsh ----

   // Diagnostic reads existing files only; processing and cache recipes unchanged.
   function coverageHoleCandidates(image, notify) {
      const w=image.width,h=image.height,points=[],buckets={};let runs=0;
      for(let y0=32;y0<h-32;y0+=64){
         const end=Math.min(h-32,y0+64),start=y0-32;
         const values=readImageSamples(image,new Rect(0,start,w,end+32),0);
         for(let y=y0;y<end;++y){
            const offset=(y-start)*w;
            for(let x=32;x<w-32;++x){
               if(values[offset+x]>.5 || !(values[offset+x-1]>.5))continue;
               let right=x;
               while(right<w-32 && !(values[offset+right]>.5) && right-x<=32)++right;
               if(right-x>32 || !(values[offset+right]>.5))continue;
               let enclosed=true;
               for(let k=x;k<right;++k)if(!(values[offset-32*w+k]>.5 && values[offset+32*w+k]>.5))enclosed=false;
               if(!enclosed)continue;
               ++runs;
               const key=Math.min(3,Math.floor(x*4/w))+','+Math.min(3,Math.floor(y*4/h));
               if((buckets[key]||0)<2 && !points.some(function(p){return Math.abs(p.x-x)<24 && Math.abs(p.y-y)<24;})){
                  points.push({x:x,y:y,runWidth:right-x});buckets[key]=(buckets[key]||0)+1;
               }
            }
         }
         if(notify)notify('Scanning coverage: '+Math.round(end*100/h)+'%');processEvents();
      }
      return {width:w,height:h,candidateRuns:runs,points:points,selection:'Up to two separated short-run candidates per 4x4 region; not a complete hole census'};
   }
function reviewSubs(){
function quant(a,q){
   if(!a.length)return null;
   a.sort((x,y)=>x-y);
   return a[Math.round((a.length-1)*q)];
}
function components(ids){
   const left=ids.slice(),out=[];
   while(left.length){
      const comp=[left.pop()];
      for(let t=0;t<comp.length;t++){
         const i=comp[t];
         for(let k=left.length-1;k>=0;k--){
            const j=left[k];
            if(Math.abs(i%7-j%7)+Math.abs(Math.floor(i/7)-Math.floor(j/7))===1)comp.push(left.splice(k,1)[0]);
         }
      }
      out.push(comp);
   }
   return out.sort((a,b)=>b.length-a.length);
}
function judge(r,group){
   const peers=group.filter(p=>p!==r);
   r.peers=peers.length;r.mark=[];r.status="Limited";r.score=0;
   const valid=r.n.filter(Number.isFinite);
   r.stars=valid.reduce((a,b)=>a+b,0);
   if(valid.length<20){r.reason="Too few usable sample areas";return;}
   if(r.stars<25){r.status="Broad loss";r.reason="Fewer than 25 stellar peaks across usable patches. Check signal, focus or obstruction.";r.score=85;return;}
   if(peers.length<3){r.reason="Need at least four comparable frames";return;}
   const ratios=[],base=[],scatter=[],bg=[];
   for(let i=0;i<49;i++){
      const counts=peers.map(p=>p.n[i]).filter(Number.isFinite);
      const ref=quant(counts,.60);
      base.push(ref);const quantileCenter=quant(counts,.5);
      scatter.push(1.4826*quant(counts.map(c=>Math.abs(c-quantileCenter)),.5));
      ratios.push(counts.length>=3&&ref>=6&&r.n[i]!==null?r.n[i]/ref:null);
      const skies=r.sky?peers.map(p=>p.sky[i]).filter(Number.isFinite):[];
      bg.push(skies.length>=3&&Number.isFinite(r.sky[i])?r.sky[i]-quant(skies,.5):null);
   }
   const usable=ratios.filter(Number.isFinite);
   if(usable.length<12){r.reason="Weak reference star field";return;}
   const bgCenter=quant(bg.filter(Number.isFinite),.5);
   const bgDev=1.4826*quant(bg.filter(Number.isFinite).map(v=>Math.abs(v-bgCenter)),.5);
   const typical=Math.min(1.25,quant(usable,.65));
   r.ret=Math.round(100*quant(usable,.5));
   r.relative=ratios.map(x=>x===null||!typical?null:Math.round(100*x/typical));
   const low=[],skyHits=[],healthy=[];
   for(let i=0;i<49;i++){
      if(ratios[i]===null||typical<.25)continue;
      const exp=base[i]*typical,obs=r.n[i],deficit=exp-obs;
      const z=deficit/Math.sqrt(exp+1+Math.pow(.35*scatter[i]*typical,2));
      if(r.relative[i]>=72)healthy.push(i);
      if(exp>=9&&r.relative[i]<=45&&z>=2.4)low.push(i);
      if(bg[i]!==null&&Math.abs(bg[i]-bgCenter)>Math.max(3*bgDev,2*r.noise[i])&&r.relative[i]<=60&&z>=2)skyHits.push(i);
   }
   const clusters=components(low.concat(skyHits.filter(i=>low.indexOf(i)<0))).filter(c=>c.length>=2);
   r.mark=[].concat.apply([],clusters);
   const strongest=(clusters[0]||[]).length;
   const extra=r.mark.filter(i=>skyHits.indexOf(i)>=0).length;
   if(strongest>=2&&healthy.length>=8){
      r.status="Local loss";r.score=55+Math.min(32,4*strongest)+Math.min(10,extra*3);
      r.reason=r.mark.length+" patches in clusters with low star counts"+(extra?"; "+extra+" also show unusual sky levels":"")+(r.ret<45?"; also low overall":"");
   }else if(r.ret<45){
      r.status="Broad loss";r.reason="Median star count below 45% of the comparison level. Check cloud, focus or obstruction.";
      r.score=90-r.ret;
   }else{
      r.status="Unflagged";r.reason="No strong clustered or broad star loss in sampled areas";
   }
}
function scoreGroups(rows){
   const groups=new Map();
   for(const r of rows){
      if(!r.n)continue;
      if(!groups.has(r.group))groups.set(r.group,[]);
      groups.get(r.group).push(r);
   }
   groups.forEach(g=>g.forEach(r=>judge(r,g)));
   rows.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
}
// Input is read only. No registration, image edits or project changes.
function coord(v,isRA){
   if(!v)return null;
   const a=v.trim().replace(/[hHdDmMsS]/g,":").split(/[:\s]+/);
   if(a.length===1)return Number.isFinite(+v)?+v:null;
   const val=(v.charAt(0)==="-"?-1:1)*(Math.abs(+a[0])+(+a[1])/60+(+(a[2]||0))/3600)*(isRA?15:1);
   return isFinite(val)?val:null;
}
const fields=[];
function field(win,path){
   const tags=Object.create(null);
   for(const k of win.keywords||[])tags[String(k.name).toUpperCase().trim()]=String(k.strippedValue||k.value||"").split("'").join("").trim();
   const type=tags.IMAGETYP||tags.IMAGETYPE||tags.FRAMETYP||tags.FRAME||"";
   const file=path.split("/").pop();
   if(/flat|dark|bias|offset|master/i.test(type)||/^(master|flat|dark|bias|offset)/i.test(file))return null;
   const im=win.mainView.image;
   if(im.numberOfChannels!==1||tags.BAYERPAT)return "Visual only";
   if(Math.min(im.width,im.height)<512)throw Error("Image too small for 49 separate patches.");
   const filter=tags.FILTER||tags.FILTERID||tags.FILTNAME||"";
   const exp=Number(tags.EXPTIME||tags.EXPOSURE);
   const target=tags.OBJECT||tags.OBJNAME||"";
   const ra=coord(tags.OBJCTRA||tags.CRVAL1||tags.RA,true);
   const dec=coord(tags.OBJCTDEC||tags.CRVAL2||tags.DEC,false);
   const pos=ra!==null&&dec!==null;
   const ma=file.match(/_(-?[0-9.]+)deg/i);
   let angle=Number(tags.CROTA2||tags.ROTANGLE||tags.POSANGLE||(ma?ma[1]:NaN));
   if(tags.CD1_1&&tags.CD2_1)angle=Math.atan2(+tags.CD2_1,+tags.CD1_1)*180/Math.PI;
   if(!isFinite(angle)&&tags.PIERSIDE)angle=/west/i.test(tags.PIERSIDE)?180:0;
   const dir=path.slice(0,path.lastIndexOf("/"));
   const key=JSON.stringify([filter.toUpperCase(),exp,im.width,im.height,tags.XBINNING,tags.YBINNING,tags.INSTRUME,tags.GAIN,tags.FOCALLEN,target.toUpperCase(),pos,isFinite(angle),!target&&(!pos||!filter||!exp||!isFinite(angle))?dir:""]);
   const limit=tags.XPIXSZ>0&&tags.FOCALLEN>0?Math.min(.20,Math.max(.008,Math.min(im.width,im.height)*.0000573*tags.XPIXSZ/tags.FOCALLEN*.06)):.09;
   function diff(x,y){return Math.abs(((x-y+540)%360+360)%360-180);}
   for(const f of fields){
      if(f.key!==key)continue;
      if(pos&&!/[_ -]([0-9]+-[0-9]+|PANEL[_ -]?[0-9]+)$/i.test(target)&&Math.hypot((dec-f.dec),diff(ra,f.ra)*Math.cos(dec*Math.PI/180))>limit)continue;
      if(isFinite(angle)&&diff(angle,f.angle)>5)continue;
      return f.label;
   }
   const label=(filter||"?")+" "+(exp||"?")+"s · "+(target||"Unnamed")+" · field "+(fields.length+1);
   fields.push({key:key,ra:ra,dec:dec,angle:angle,label:label});return label;
}
let useArray=false;
function samples(im,x,y,w,h,buf){
   const rect=new Rect(x,y,x+w,y+h);
   let ret;
   if(!useArray){
      try{ret=im.getSamples(buf,rect,0);}catch(e){useArray=true;}
   }
   if(useArray){buf=[];ret=im.getSamples(buf,rect,0);}
   const d=ret&&typeof ret.length==="number"?ret:buf;
   if(d.length!==w*h)throw Error("Pixel read size mismatch");
   return d;
}
function detect(data,n,widths,ecc){
   const a=[],diff=[];
   for(let i=n+1;i<data.length-n-1;i+=41){
      const v=data[i];
      if(!Number.isFinite(v)||v===0)continue;
      a.push(v);diff.push(Math.abs(v-data[i+1]));
   }
   if(a.length<.85*n*n/41)return [null,null,null];
   const m=quant(a,.5);
   let sig=quant(diff,.5)/.954;
   if(!(sig>0))sig=1.4826*quant(a.map(x=>Math.abs(x-m)),.5);
   if(!(sig>0))return [null,m,0];
   const cut=m+6*sig,side=m+3*sig;
   let hits=0;
   for(let y=4;y<n-4;y++)for(let i=y*n+4;i<(y+1)*n-4;i++){
      const v=data[i];
      if(!(v>cut)||v>=.98||data[i-1]>=v||data[i+1]>v||data[i-n]>=v||data[i+n]>v)continue;
      if(data[i-n-1]>=v||data[i-n+1]>=v||data[i+n-1]>v||data[i+n+1]>v)continue;
      let c=0;
      for(let t=-n;t<=n;t+=n)for(let j=-1;j<=1;j++)if(data[i+t+j]>side)c++;
      if(c>=5&&v-Math.max(data[i-3],data[i+3],data[i-3*n],data[i+3*n])>2*sig){
         hits++;
         if(hits<=5&&widths.length<160){
            const p=referenceStarProfile(data,n,n,{x:i%n,y:y});
            if(p){widths.push(2.35482*p.radius/Math.sqrt(2));ecc.push(p.eccentricity);}
         }
      }
   }
   return [hits,m,sig];
}

function readImageSamples(im,r,ch){
   const n=(r.x1-r.x0)*(r.y1-r.y0);
   return samples(im,r.x0,r.y0,r.x1-r.x0,r.y1-r.y0,new Float64Array(n));
}
function choose(title){
   const d=new GetDirectoryDialog;d.caption=title;
   if(!d.execute())return "";
   const v=("directoryPath" in d&&d.directoryPath)||("directory" in d&&d.directory);
   if(!v)throw Error("No directory selected");
   return String(v).replace(/\\/g,"/").replace(/\/+$/,"");
}
const root=choose("Choose a light folder — all subfolders included");if(!root)return;
const bad=choose("Choose the bad-sub collection folder");if(!bad)return;
const lower=p=>p.toLowerCase();
if(lower(root)===lower(bad)||lower(root+"/").startsWith(lower(bad+"/")))throw Error("Choose a separate destination, not the source or its parent.");
const files=[],rows=[],seen=new Set();
function walk(dir,depth){
   if(depth>64||seen.has(lower(dir))||lower(dir)===lower(bad))return;
   seen.add(lower(dir));
   const f=new FileFind,dirs=[];
   if(!f.begin(dir+"/*"))return;
   try{do{
      if(f.name==="."||f.name===".."||("isSymbolicLink" in f&&f.isSymbolicLink))continue;
      const p=dir+"/"+f.name;
      if(f.isDirectory)dirs.push(p);
      else if(/[.](fit|fits|fts)$/i.test(f.name))files.push(p);
   }while(f.next());}finally{f.end();}
   dirs.forEach(p=>walk(p,depth+1));
}
walk(root,0);files.sort();
if(!files.length)throw Error("No FITS files found.");
function mkdir(p){if(!File.directoryExists(p))File.createDirectory(p);}
const logDir=bad+"/logs";mkdir(logDir);
const stamp=String(Date.now()),report=logDir+"/SubReview-"+stamp+".json";
function save(){
   const temp=report+".part",old=report+".previous",f=new File;
   if(File.exists(temp))throw Error("Unfinished report: "+temp);
   f.createForWriting(temp);
   try{f.outText(JSON.stringify({version:1,source:root,destination:bad,filesFound:files.length,
      grid:"7x7 row major, zero-based; stars = sampled peaks, FWHM = Gaussian moment estimate in pixels",rows:rows}));}finally{f.close();}
   if(File.exists(report)){
      if(File.exists(old))File.remove(old);
      File.move(report,old);
   }
   File.move(temp,report);
}
function inspect(path){
   const wins=ImageWindow.open(path);
   try{
      if(!wins||wins.length!==1)throw Error("Expected one image");
      const win=wins[0],im=win.mainView.image,g=field(win,path);
      if(!g)return {path:path,status:"Calibration",score:-3};
      if(g==="Visual only")return {path:path,status:g,reason:"Color or Bayer frame",score:-1};
      const size=Math.min(320,Math.floor(Math.min(im.width,im.height)/7)),buf=new Float64Array(size*size);
      const r={path:path,group:g,n:[],sky:[],noise:[],patch:size,width:im.width,height:im.height},widths=[],ecc=[];
      for(let j=0;j<7;j++)for(let i=0;i<7;i++){
         const x=Math.round(i*(im.width-size)/6),y=Math.round(j*(im.height-size)/6);
         const d=detect(samples(im,x,y,size,size,buf),size,widths,ecc);
         r.n.push(d[0]);r.sky.push(d[1]);r.noise.push(d[2]);
      }
      r.profiles=widths.length;r.fwhm=quant(widths,.5);r.eccentricity=quant(ecc,.5);
      return r;
   }finally{(wins||[]).forEach(w=>{if(w&&!w.isNull)w.forceClose();});}
}
function rate(){
   scoreGroups(rows);
   for(const r of rows){
      if(!r.n)continue;
      // Inspect persistent edge loss even when every peer has the same obstruction.
      const sides=[0,1,2,3].map(s=>Array.from({length:7},(_,i)=>[7*i,7*i+6,i,42+i][s]));
      const interior=r.n.filter((v,k)=>k%7>0&&k%7<6&&k>=7&&k<42&&Number.isFinite(v));
      const center=quant(interior,.5);
      r.edgeCounts=sides.map(side=>quant(side.map(k=>r.n[k]).filter(Number.isFinite),.5));
      if(center>=8&&interior.length>=18)sides.forEach((side,i)=>{
         const weak=side.filter(k=>Number.isFinite(r.n[k])&&r.n[k]<=center*.25);
         if(weak.length>=5){
            r.mark=Array.from(new Set(r.mark.concat(weak)));
            if(r.score<40){r.status="Edge check";r.score=40;r.reason="Low edge counts vs interior; check for persistent obstruction or naturally sparse sky.";}
         }
      });
      const peers=rows.filter(p=>p!==r&&p.group===r.group&&p.profiles>=25).map(p=>p.fwhm);
      if(r.profiles>=25&&peers.length>=3){
         const m=quant(peers,.5),sigma=1.4826*quant(peers.map(v=>Math.abs(v-m)),.5);
         r.peerFwhm=m;
         if(r.fwhm>Math.max(1.35*m,m+3*sigma)){
            r.reason="Wide stars vs peers. "+r.reason;r.score=Math.max(r.score,65);
            if(r.status==="Unflagged"||r.status==="Limited"||r.status==="Edge check")r.status="Focus";
         }
      }
   }
   rows.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
}
function collect(r,move){
   const rel=r.path.slice(root.length+1).split("/");
   let dir=bad;
   for(let i=0;i<rel.length-1;i++){dir+="/"+rel[i];mkdir(dir);}
   const dst=dir+"/"+rel.pop(),tmp=dst+"."+stamp+".part";
   if(File.exists(dst)||File.exists(tmp))throw Error("Destination exists. Nothing overwritten: "+dst);
   if(move){
      File.move(r.path,dst);
      if(!File.exists(dst)||File.exists(r.path))throw Error("Check move result: "+dst);
   }else{
      const a=new File,b=new File;
      a.openForReading(r.path);
      try{
         const size=a.size;if(!size)throw Error("Empty source");
         b.createForWriting(tmp);
         try{
            for(let left=size;left>0;){
               const k=Math.min(4194304,left),buf=a.read(DataType_ByteArray,k);
               if(buf.length!==k)throw Error("Short read");
               b.write(buf);left-=k;
            }
            if(b.size!==size)throw Error("Incomplete copy");
         }finally{b.close();}
      }finally{a.close();}
      if(File.exists(dst))throw Error("Destination now exists");
      File.move(tmp,dst);
   }
   r.destination=dst;r.action=move?"Moved":"Copied";
}
const dlg=new Dialog;dlg.windowTitle="AstroHog • Sub Review";
const status=new Label(dlg),info=new Label(dlg),view=new WebView(dlg);
view.setMinSize(420,240);info.wordWrapping=true;
let items=[],index=0,started=false,stop=false,scanning=false,locked=false;
function notice(e){(new MessageBox(String(e),"Sub Review",StdIcon_Warning,StdButton_Ok)).execute();}
function btn(label,fn){
   const b=new PushButton(dlg);b.text=label;
   b.onClick=function(){if(locked)return;locked=true;try{fn();}catch(e){notice(e);}finally{locked=false;}};
   return b;
}
const mode=new ComboBox(dlg);mode.addItem("Copy bad subs");mode.addItem("Move bad subs");mode.currentItem=1;
mode.toolTip="Move changes the original paths and can break an existing project. Use Copy for saved plans.";
const scan=btn("Scan",run),halt=new PushButton(dlg);
halt.text="Stop and review";halt.enabled=false;halt.onClick=function(){stop=true;};
const prev=btn("Previous",()=>show(index-1)),next=btn("Next",()=>show(index+1));
const good=btn("Clean",()=>label("Clean")),tree=btn("Tree",()=>label("Tree")),blur=btn("Blur",()=>label("Blur")),other=btn("Other bad",()=>label("Other"));
const done=btn("Close",()=>dlg.done(StdDialogCode_Ok));
const alerts=new CheckBox(dlg);alerts.text="Show alert areas";alerts.checked=true;
alerts.onCheck=function(){if(items.length&&!locked)show(index);};
const buttons=[prev,next,good,tree,blur,other];buttons.forEach(b=>b.enabled=false);
const top=new HorizontalSizer,nav=new HorizontalSizer;top.spacing=6;nav.spacing=5;
[mode,scan,halt,alerts].forEach(b=>top.add(b));top.addStretch();top.add(done);
buttons.forEach(b=>nav.add(b));nav.addStretch();
dlg.sizer=new VerticalSizer;dlg.sizer.margin=8;dlg.sizer.spacing=6;
dlg.sizer.add(top);dlg.sizer.add(status);dlg.sizer.add(view,100);dlg.sizer.add(info);dlg.sizer.add(nav);
status.text=files.length+" FITS files • only flagged frames will appear";
info.text="Move is selected by default. Choose Copy to preserve original paths. Tree, Blur and Other bad immediately collect the visible frame and advance. Clean only labels it.";
info.toolTip=bad;
function run(){
   if(started)return;
   if(mode.currentItem===1&&(new MessageBox("Move marked originals to "+bad+"? Saved plans may lose these paths. This applies to all bad labels this session.","Sub Review",StdIcon_Question,StdButton_No,StdButton_Yes)).execute()!==StdButton_Yes)return;
   save();started=true;scanning=true;mode.enabled=scan.enabled=done.enabled=false;halt.enabled=true;
   try{
      for(let i=0;i<files.length;i++){
         status.text="Scanning "+(i+1)+" / "+files.length;processEvents();if(stop)break;
         try{rows.push(inspect(files[i]));}catch(e){rows.push({path:files[i],status:"Error",reason:String(e),score:-2});}
         if(i%25===24)save();
      }
      rate();save();console.noteln("Sub Review report: "+report);
      items=rows.filter(r=>["Local loss","Broad loss","Focus","Edge check"].includes(r.status));
      const unsupported=rows.filter(r=>["Visual only","Error","Limited"].includes(r.status)).length;
      console.noteln("Sub Review: "+items.length+" flagged; "+unsupported+" limited, unsupported or unreadable.");
      if(items.length)show(0);else{
         status.text="No flagged subs in "+rows.length+" scanned files.";
         info.text=unsupported+" limited, unsupported or unreadable. See report in the destination logs folder.";
      }
   }finally{scanning=false;done.enabled=true;halt.enabled=false;}
}
function label(value){
   const r=items[index];if(!r||r.action||!r.previewOK)return;
   if(value!=="Clean")collect(r,mode.currentItem===1);
   r.label=value;save();
   if(index+1<items.length)show(index+1);else{show(index);notice("End of list. Report: "+report);}
}
function show(i){
   if(i<0||i>=items.length)return;
   index=i;const r=items[i],path=r.destination||r.path;
   r.previewOK=false;buttons.forEach(b=>b.enabled=false);prev.enabled=i>0;next.enabled=i+1<items.length;
   status.text=(i+1)+" / "+items.length+" flagged • "+r.status+" • "+(r.label||"Unreviewed")+" • "+path.split("/").pop();
   status.toolTip=path;
   info.text=(r.n?r.stars+" sampled peaks • FWHM "+(r.fwhm?r.fwhm.toFixed(2)+" px":"n/a")+" ("+r.profiles+" profiles) • ":"")+r.reason;
   const f=blinkLoad({resolved:path});
   try{
      if(f.error)throw Error(f.error);
      const v=blinkRender(f,Math.max(400,Math.min(1600,view.width-8)),Math.max(240,Math.min(1100,view.height-8)));
      const marks=alerts.checked?(r.mark||[]).map(k=>{
         const x=(k%7)*(r.width-r.patch)/6,y=Math.floor(k/7)*(r.height-r.patch)/6;
         return '<rect x="'+x+'" y="'+y+'" width="'+r.patch+'" height="'+r.patch+'" fill="none" stroke="orange" stroke-width="2" vector-effect="non-scaling-stroke"/>';
      }).join(""):"";
      const overlay=marks?'<svg viewBox="0 0 '+r.width+' '+r.height+'" style="position:absolute;inset:0;width:100%;height:100%">'+marks+'</svg>':"";
      view.setHTML('<!doctype html><body style="background:#111;margin:0;display:grid;place-items:center;height:100vh"><div style="position:relative;width:min(100vw,'+(100*v.w/v.h)+'vh);aspect-ratio:'+v.w+'/'+v.h+'"><img style="display:block;width:100%;height:100%" src="'+v.url+'">'+overlay+'</div></body>');
      r.previewOK=true;[tree,blur,other,good].forEach(b=>b.enabled=!r.action);
   }catch(e){view.setHTML("");info.text=String(e);}
   finally{if(f.win&&!f.win.isNull)f.win.forceClose();}
}
dlg.onClose=function(){if(scanning){stop=true;return false;}return true;};
dlg.adjustToContents();dlg.resize(870,620);dlg.execute();

}
   function scanPlanTrees(ui,folder){
const head="<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n"+
"<title>Tree Scan | AstroHog</title>\n"+
"<style>\n"+
"*{box-sizing:border-box}body{margin:0 auto;max-width:1360px;padding:26px;color:#e2e8f0;background:#0b121b;font:15px/1.5 system-ui,sans-serif}\n"+
"header{display:flex;align-items:center;gap:14px;flex-wrap:wrap}h1{margin:0;font-size:26px;letter-spacing:-.5px}b{color:#5edcd7}p{color:#aec1d5;margin:8px 0}small{display:block;color:#9cb4c9}nav{display:flex;gap:8px;flex-wrap:wrap;margin:22px 0 13px}button,input{background:#172636;color:inherit;border:1px solid #374658;border-radius:7px;padding:9px 11px;font:inherit}button{cursor:pointer}button:hover,button.active{border-color:#61d7d4;color:#73ebe8}input{flex:auto;min-width:140px}main{display:grid;grid-template-columns:minmax(300px,40%) 1fr;gap:18px}section,article{border:1px solid #2c4055;border-radius:12px;background:#111e2c;padding:15px;min-width:0}#list{height:62vh;overflow:auto;padding:0 8px 0 0}#list button{display:block;width:100%;text-align:left;margin:0 0 6px;font-size:13px;overflow-wrap:anywhere}#list button.active{background:#17323d}strong{color:#ffbc78}#frame{position:relative;margin:14px auto;background:#0b121b;max-width:610px}img{display:block;width:100%;max-height:52vh}#grid{display:grid;grid-template-columns:repeat(7,1fr);grid-template-rows:repeat(7,1fr);aspect-ratio:1.65}#grid.overlay{position:absolute;inset:0;aspect-ratio:auto}#grid div{display:grid;place-items:center;border:1px solid #85a2bd24;font-size:14px}#grid .mark{outline:2px solid #ff9959;outline-offset:-2px;background:#e9723533}#grid.overlay div{font-size:0}#grid.overlay div:hover{background:#0b121bc9;font-size:14px}#detail,#file{overflow-wrap:anywhere}#file{user-select:all;margin:9px 0;color:#b5edee;font-size:13px}footer{margin-top:14px;color:#9db3c9;font-size:13px}#tools{display:flex;flex-wrap:wrap;gap:6px}#tools button{font-size:13px}#summary{color:#ffcf90}button:disabled{opacity:.5} @media(max-width:800px){body{padding:12px}main{display:block}#list{height:23vh}section{margin-bottom:12px}}\n"+
"</style>\n"+
"<header><h1><b>AstroHog</b> / Tree Scan</h1><span id=\"summary\"></span></header>\n"+
"<p id=\"intro\"></p><nav id=\"bar\"></nav>\n"+
"<main><section><div id=\"list\"></div></section><article>\n"+
"<div id=\"tools\"><button id=\"prev\">\u2190</button><button id=\"next\">\u2192</button><button id=\"toggle\">Show counts</button><button id=\"copy\">Copy path</button><button id=\"export\">Save filtered list</button></div>\n"+
"<div id=\"file\"></div><div id=\"detail\"></div><div id=\"frame\"></div><small id=\"legend\"></small>\n"+
"</article></main>\n"+
"<footer>Orange borders mark neighboring areas with unusually few stars. Broad loss can also mean haze, cloud, focus or tracking issues. A low count is a review cue, not a confirmed tree. A thin branch between samples or an obstruction present in all frames may be missed. No files were moved or deleted.</footer>\n"+
"<script>\n"+
"const pics=[];\n";
const foot="\n"+
"const $=id=>document.getElementById(id),audit=!pics.length;\n"+
"const search=document.createElement(\"input\");\n"+
"search.placeholder=\"Filter by name, field or filter\";search.type=\"search\";\n"+
"const modes={\"Review\":r=>r.score>0,\"Local\":r=>r.status===\"Local loss\",\"Broad\":r=>r.status===\"Broad loss\",\"Limited\":r=>r.status===\"Limited\",\"Errors\":r=>r.status===\"Error\",\"Skipped\":r=>r.status===\"Skipped\",\"All\":()=>true};\n"+
"const count=rows.filter(modes.Review).length;\n"+
"let mode=count?\"Review\":\"All\",visible=[],idx=0,counts=audit;\n"+
"$(\"summary\").textContent=count+\" for review / \"+rows.length+\" files\";\n"+
"$(\"intro\").textContent=audit?\"Veil \u2022 Existing registered-frame audit. Counts only; the raw FITS were not rescanned.\":\"Mono FITS \u2022 Stretched sampling previews. Select a frame or use the arrow keys. Compare with nearby exposures before deciding.\";\n"+
"const tabs={};\n"+
"for(const key in modes){\n"+
" const n=rows.filter(modes[key]).length;\n"+
" if(!n)continue;\n"+
" const b=document.createElement(\"button\");tabs[key]=b;b.textContent=key+\" \"+n;b.onclick=()=>{mode=key;refresh()};$(\"bar\").append(b);\n"+
"}\n"+
"$(\"bar\").append(search);search.oninput=refresh;\n"+
"function refresh(){\n"+
" for(const k in tabs)tabs[k].classList.toggle(\"active\",k===mode);\n"+
" const q=search.value.trim().toLowerCase();\n"+
" visible=rows.filter(r=>modes[mode](r)&&(r.path+\" \"+(r.group||\"\")).toLowerCase().includes(q));\n"+
" $(\"list\").replaceChildren();\n"+
" visible.forEach((r,i)=>{\n"+
" const b=document.createElement(\"button\");b.textContent=r.path.split(\"/\").pop();\n"+
" const info=document.createElement(\"small\");info.textContent=r.status+\" \u00b7 \"+(r.group||\"\");b.append(info);b.onclick=()=>show(i);$(\"list\").append(b);\n"+
" });\n"+
" $(\"list\").scrollTop=0;show(0);\n"+
"}\n"+
"function show(i){\n"+
" idx=Math.max(0,Math.min(visible.length-1,i));const r=visible[idx];\n"+
" Array.from($(\"list\").children).forEach((b,j)=>b.classList.toggle(\"active\",j===idx));\n"+
" $(\"frame\").replaceChildren();$(\"legend\").textContent=\"\";$(\"detail\").textContent=\"\";$(\"copy\").textContent=audit?\"Copy filename\":\"Copy path\";\n"+
" $(\"file\").textContent=r?r.path:\"No matching files\";$(\"toggle\").hidden=!r||!pics[r.id];if(!r)return;\n"+
" const b=document.createElement(\"strong\");b.textContent=r.status+\" \u00b7 \";$(\"detail\").append(b,r.reason);\n"+
" if(!r.n)return;\n"+
" const meta=document.createElement(\"small\");\n"+
" meta.textContent=r.stars+\" sampled peaks \u00b7 \"+r.peers+\" peers\"+(r.ret!=null?\" \u00b7 median count \"+r.ret+\"% of local reference\":\"\");$(\"detail\").append(meta);\n"+
" const grid=document.createElement(\"div\");grid.id=\"grid\";\n"+
" if(!counts&&pics[r.id]){const im=new Image();im.src=pics[r.id];im.alt=\"Stretched sampling preview\";$(\"frame\").append(im);grid.className=\"overlay\";}\n"+
" $(\"toggle\").textContent=counts?\"Show preview\":\"Show counts\";\n"+
" r.n.forEach((n,k)=>{\n"+
" const d=document.createElement(\"div\"),v=(r.relative||[])[k];\n"+
" d.textContent=n===null?\"\u2013\":n;\n"+
" d.title=\"Row \"+(1+Math.floor(k/7))+\" \u00b7 column \"+(1+k%7)+\" \u00b7 \"+(n===null?\"no sample\":n+\" peaks\")+(v==null?\"\":\" \u00b7 \"+v+\"% after frame normalization\");\n"+
" if(r.mark.includes(k))d.className=\"mark\";\n"+
" else if(counts&&v!=null)d.style.background=\"rgba(47,164,166,\"+Math.min(.55,.0035*v)+\")\";\n"+
" grid.append(d);\n"+
" });\n"+
" $(\"frame\").append(grid);$(\"legend\").textContent=counts?\"Peak counts by sample. Darker teal means lower relative retention. Dash = unavailable. Hover for details.\":\"Orange outlines indicate the approximate regions to inspect. Hover to see counts.\";\n"+
"}\n"+
"function step(n){show(idx+n);const b=$(\"list\").children[idx];if(b)b.scrollIntoView({block:\"nearest\"});}\n"+
"$(\"prev\").onclick=()=>step(-1);$(\"next\").onclick=()=>step(1);\n"+
"$(\"toggle\").onclick=()=>{counts=!counts;show(idx)};\n"+
"document.onkeydown=e=>{if(e.target===search)return;if(e.key===\"ArrowRight\"||e.key===\"ArrowDown\"){e.preventDefault();step(1)}if(e.key===\"ArrowLeft\"||e.key===\"ArrowUp\"){e.preventDefault();step(-1)}};\n"+
"$(\"copy\").onclick=async()=>{if(!visible[idx])return;try{await navigator.clipboard.writeText(visible[idx].path);$(\"copy\").textContent=\"Copied\"}catch(e){const s=getSelection();s.selectAllChildren($(\"file\"));$(\"copy\").textContent=\"Press Ctrl/Cmd+C\"}};\n"+
"$(\"export\").onclick=()=>{if(!visible.length)return;const a=document.createElement(\"a\");a.href=URL.createObjectURL(new Blob([visible.map(r=>r.path).join(\"\\r\\n\")],{type:\"text/plain\"}));a.download=\"TreeScan-\"+mode+\".txt\";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)};\n"+
"refresh();\n"+
"</script></html>\n";
// Evaluate a frame against the other exposures of its own field.
function quant(a,q){
   if(!a.length)return null;
   a.sort((x,y)=>x-y);
   return a[Math.round((a.length-1)*q)];
}
function components(ids){
   const left=ids.slice(),out=[];
   while(left.length){
      const comp=[left.pop()];
      for(let t=0;t<comp.length;t++){
         const i=comp[t];
         for(let k=left.length-1;k>=0;k--){
            const j=left[k];
            if(Math.abs(i%7-j%7)+Math.abs(Math.floor(i/7)-Math.floor(j/7))===1)comp.push(left.splice(k,1)[0]);
         }
      }
      out.push(comp);
   }
   return out.sort((a,b)=>b.length-a.length);
}
function judge(r,group){
   const peers=group.filter(p=>p!==r);
   r.peers=peers.length;r.mark=[];r.status="Limited";r.score=0;
   const valid=r.n.filter(Number.isFinite);
   r.stars=valid.reduce((a,b)=>a+b,0);
   if(valid.length<20){r.reason="Too few usable sample areas";return;}
   if(r.stars<25){r.status="Broad loss";r.reason="Fewer than 25 stellar peaks across usable patches. Check signal, focus or obstruction.";r.score=85;return;}
   if(peers.length<3){r.reason="Need at least four comparable frames";return;}
   const ratios=[],base=[],scatter=[],bg=[];
   for(let i=0;i<49;i++){
      const counts=peers.map(p=>p.n[i]).filter(Number.isFinite);
      const ref=quant(counts,.60);
      base.push(ref);const quantileCenter=quant(counts,.5);
      scatter.push(1.4826*quant(counts.map(c=>Math.abs(c-quantileCenter)),.5));
      ratios.push(counts.length>=3&&ref>=6&&r.n[i]!==null?r.n[i]/ref:null);
      const skies=r.sky?peers.map(p=>p.sky[i]).filter(Number.isFinite):[];
      bg.push(skies.length>=3&&Number.isFinite(r.sky[i])?r.sky[i]-quant(skies,.5):null);
   }
   const usable=ratios.filter(Number.isFinite);
   if(usable.length<12){r.reason="Weak reference star field";return;}
   const bgCenter=quant(bg.filter(Number.isFinite),.5);
   const bgDev=1.4826*quant(bg.filter(Number.isFinite).map(v=>Math.abs(v-bgCenter)),.5);
   const typical=Math.min(1.25,quant(usable,.65));
   r.ret=Math.round(100*quant(usable,.5));
   r.relative=ratios.map(x=>x===null||!typical?null:Math.round(100*x/typical));
   const low=[],skyHits=[],healthy=[];
   for(let i=0;i<49;i++){
      if(ratios[i]===null||typical<.25)continue;
      const exp=base[i]*typical,obs=r.n[i],deficit=exp-obs;
      const z=deficit/Math.sqrt(exp+1+Math.pow(.35*scatter[i]*typical,2));
      if(r.relative[i]>=72)healthy.push(i);
      if(exp>=9&&r.relative[i]<=45&&z>=2.4)low.push(i);
      if(bg[i]!==null&&Math.abs(bg[i]-bgCenter)>Math.max(3*bgDev,2*r.noise[i])&&r.relative[i]<=60&&z>=2)skyHits.push(i);
   }
   const clusters=components(low.concat(skyHits.filter(i=>low.indexOf(i)<0))).filter(c=>c.length>=2);
   r.mark=[].concat.apply([],clusters);
   const strongest=(clusters[0]||[]).length;
   const extra=r.mark.filter(i=>skyHits.indexOf(i)>=0).length;
   if(strongest>=2&&healthy.length>=8){
      r.status="Local loss";r.score=55+Math.min(32,4*strongest)+Math.min(10,extra*3);
      r.reason=r.mark.length+" patches in clusters with low star counts"+(extra?"; "+extra+" also show unusual sky levels":"")+(r.ret<45?"; also low overall":"");
   }else if(r.ret<45){
      r.status="Broad loss";r.reason="Median star count below 45% of the comparison level. Check cloud, focus or obstruction.";
      r.score=90-r.ret;
   }else{
      r.status="Unflagged";r.reason="No strong clustered or broad star loss in sampled areas";
   }
}
function scoreGroups(rows){
   const groups=new Map();
   for(const r of rows){
      if(!r.n)continue;
      if(!groups.has(r.group))groups.set(r.group,[]);
      groups.get(r.group).push(r);
   }
   groups.forEach(g=>g.forEach(r=>judge(r,g)));
   rows.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
}
// Input is read only. No registration, image edits or project changes.
function coord(v,isRA){
   if(!v)return null;
   const a=v.trim().replace(/[hHdDmMsS]/g,":").split(/[:\s]+/);
   if(a.length===1)return Number.isFinite(+v)?+v:null;
   const val=(v.charAt(0)==="-"?-1:1)*(Math.abs(+a[0])+(+a[1])/60+(+(a[2]||0))/3600)*(isRA?15:1);
   return isFinite(val)?val:null;
}
const fields=[];
function field(win,path){
   const tags=Object.create(null);
   for(const k of win.keywords||[])tags[String(k.name).toUpperCase().trim()]=String(k.strippedValue||k.value||"").split("'").join("").trim();
   const type=tags.IMAGETYP||tags.IMAGETYPE||tags.FRAMETYP||tags.FRAME||"";
   const file=path.split("/").pop();
   if(/flat|dark|bias|offset|master/i.test(type)||/^(master|flat|dark|bias|offset)/i.test(file))return null;
   const im=win.mainView.image;
   if(im.numberOfChannels!==1||tags.BAYERPAT)throw Error("Use mono lights. Color or Bayer data not scored.");
   if(Math.min(im.width,im.height)<512)throw Error("Image too small for 49 separate patches.");
   const filter=tags.FILTER||tags.FILTERID||tags.FILTNAME||"";
   const exp=Number(tags.EXPTIME||tags.EXPOSURE);
   const target=tags.OBJECT||tags.OBJNAME||"";
   const ra=coord(tags.OBJCTRA||tags.CRVAL1||tags.RA,true);
   const dec=coord(tags.OBJCTDEC||tags.CRVAL2||tags.DEC,false);
   const pos=ra!==null&&dec!==null;
   const ma=file.match(/_(-?[0-9.]+)deg/i);
   let angle=Number(tags.CROTA2||tags.ROTANGLE||tags.POSANGLE||(ma?ma[1]:NaN));
   if(tags.CD1_1&&tags.CD2_1)angle=Math.atan2(+tags.CD2_1,+tags.CD1_1)*180/Math.PI;
   if(!isFinite(angle)&&tags.PIERSIDE)angle=/west/i.test(tags.PIERSIDE)?180:0;
   const dir=path.slice(0,path.lastIndexOf("/"));
   const key=JSON.stringify([filter.toUpperCase(),exp,im.width,im.height,tags.XBINNING,tags.YBINNING,tags.INSTRUME,tags.GAIN,tags.FOCALLEN,target.toUpperCase(),pos,isFinite(angle),!pos||!filter||!exp||!isFinite(angle)?dir:""]);
   const limit=tags.XPIXSZ>0&&tags.FOCALLEN>0?Math.min(.20,Math.max(.008,Math.min(im.width,im.height)*.0000573*tags.XPIXSZ/tags.FOCALLEN*.06)):.09;
   function diff(x,y){return Math.abs(((x-y+540)%360+360)%360-180);}
   for(const f of fields){
      if(f.key!==key)continue;
      if(pos&&Math.hypot((dec-f.dec),diff(ra,f.ra)*Math.cos(dec*Math.PI/180))>limit)continue;
      if(isFinite(angle)&&diff(angle,f.angle)>5)continue;
      return f.label;
   }
   const label=(filter||"?")+" "+(exp||"?")+"s · "+(target||"Unnamed")+" · field "+(fields.length+1);
   fields.push({key:key,ra:ra,dec:dec,angle:angle,label:label});return label;
}
let useArray=false;
function samples(im,x,y,w,h,buf){
   const rect=new Rect(x,y,x+w,y+h);
   let ret;
   if(!useArray){
      try{ret=im.getSamples(buf,rect,0);}catch(e){useArray=true;}
   }
   if(useArray){buf=[];ret=im.getSamples(buf,rect,0);}
   const d=ret&&typeof ret.length==="number"?ret:buf;
   if(d.length!==w*h)throw Error("Pixel read size mismatch");
   return d;
}
function detect(data,n){
   const a=[],diff=[];
   for(let i=n+1;i<data.length-n-1;i+=41){
      const v=data[i];
      if(!Number.isFinite(v)||v===0)continue;
      a.push(v);diff.push(Math.abs(v-data[i+1]));
   }
   if(a.length<.85*n*n/41)return [null,null,null];
   const m=quant(a,.5);
   let sig=quant(diff,.5)/.954;
   if(!(sig>0))sig=1.4826*quant(a.map(x=>Math.abs(x-m)),.5);
   if(!(sig>0))return [null,m,0];
   const cut=m+6*sig,side=m+3*sig;
   let hits=0;
   for(let y=4;y<n-4;y++)for(let i=y*n+4;i<(y+1)*n-4;i++){
      const v=data[i];
      if(!(v>cut)||v>=.98||data[i-1]>=v||data[i+1]>v||data[i-n]>=v||data[i+n]>v)continue;
      if(data[i-n-1]>=v||data[i-n+1]>=v||data[i+n-1]>v||data[i+n+1]>v)continue;
      let c=0;
      for(let t=-n;t<=n;t+=n)for(let j=-1;j<=1;j++)if(data[i+t+j]>side)c++;
      if(c>=5&&v-Math.max(data[i-3],data[i+3],data[i-3*n],data[i+3*n])>2*sig)hits++;
   }
   return [hits,m,sig];
}

function preview(im){
   const w=Math.min(336,Math.round(336*im.width/im.height)),h=Math.max(1,Math.round(im.height*w/im.width));
   const buf=new Float64Array(im.width*2),data=[],v=[];
   for(let j=0;j<h;j++){
      const line=samples(im,0,Math.min(im.height-2,Math.floor((j+.5)*im.height/h)),im.width,2,buf);
      for(let i=0;i<w;i++){
         const a=Math.floor(im.width*i/w),b=Math.floor(im.width*(i+1)/w);
         let sum=0;
         for(let k=a;k<b;k++)sum+=line[k]+line[k+im.width];
         const z=sum/(2*(b-a));data.push(z);
         if(i%5===0&&Number.isFinite(z))v.push(z);
      }
   }
   const m=quant(v,.5),s=Math.max(1e-7,1.4826*quant(v.map(x=>Math.abs(x-m)),.5));
   return blinkBitmap(w,h,(y,b,p)=>{for(let x=0;x<w;x++)b[p+x]=Math.round(Math.max(0,Math.min(255,90+58*Math.asinh((data[y*w+x]-m)/s))));});
}
function inspect(path,id,stream){
   const windows=ImageWindow.open(path);
   try{
      if(!windows||windows.length!==1)throw Error("Expected one FITS image");
      const win=windows[0],im=win.mainView.image,group=field(win,path);
      if(!group)return {path:path,status:"Skipped",reason:"Calibration or master",score:-2};
      const row={path:path,id:id,group:group,n:[],sky:[],noise:[]};
      const size=Math.min(384,Math.floor(Math.min(im.height,im.width)/7));
      const buf=new Float64Array(size*size);
      for(let j=0;j<7;j++)for(let i=0;i<7;i++){
         const x=Math.floor((i+.5)*im.width/7-size/2),y=Math.floor((j+.5)*im.height/7-size/2);
         const d=detect(samples(im,x,y,size,size,buf),size);
         row.n.push(d[0]);row.sky.push(d[1]);row.noise.push(d[2]);
      }
      const bmp=preview(im);
      stream.outText("pics["+id+"]="+JSON.stringify(bmp)+";\n");
      return row;
   }finally{(windows||[]).forEach(w=>{if(w&&!w.isNull)w.forceClose();});}
}
   const files=uniqueSorted(includedIntegrationJobs(ui.currentManifest).reduce((a,j)=>a.concat(j.lightPaths.map(p=>resolveInputPath(p))),[]));
   if(!files.length)throw Error("No included lights in this plan.");
   const out=folder+"/AstroHog-TreeScan-"+Date.now()+".html";
   if(File.exists(out))throw Error("Report already exists");
   const stream=new File,rows=[];
   console.show();console.noteln("AstroHog Tree Scan 1.0 · "+files.length+" files");
   stream.createForWriting(out);
   try{
      stream.outText(head);
      for(let i=0;i<files.length;i++){
         const p=files[i];ui.status_Label.text="Tree scan: "+(i+1)+" / "+files.length;
         console.noteln("["+ (i+1) +"/"+files.length+"] "+p.split("/").pop());processEvents();
         try{rows.push(inspect(p,i,stream));}
         catch(e){rows.push({path:p,status:"Error",reason:String(e),score:-1});console.warningln(String(e));}
      }
      scoreGroups(rows);
      stream.outText("const rows="+JSON.stringify(rows).split("<").join(String.fromCharCode(92)+"u003c")+";\n");
      stream.outText(foot);
   }finally{stream.close();}
   const flagged=rows.filter(r=>r.score>0).length;
   console.noteln(out);
   (new MessageBox(flagged+" flagged for review out of "+files.length+" files. "+rows.filter(r=>r.status==="Error").length+" errors, "+rows.filter(r=>r.status==="Limited").length+" limited. Open this report in a browser:\n\n"+out,"AstroHog Tree Scan",StdIcon_Information,StdButton_Ok)).execute();
   }

   function auditFlatResponse(ui,folder){
      const plan=ui.currentManifest,root=ui.currentProjectDirectory,meta=frameMap(plan.frames);
      const masters=projectOutputPath(root,"calibration/masters")+"/",sets=new Map();
      includedIntegrationJobs(plan).forEach(function(job){
         const c=job.calibrationInputs;
         if(!c||!job.lightPaths.length)return;
         const direct=paths=>paths.length===1&&(c.masterPaths||[]).includes(paths[0]);
         if(!direct(c.biasPaths)&&c.biasPaths.length<3)return;
         const bp=direct(c.biasPaths)?resolveInputPath(c.biasPaths[0]):masters+"master_bias_"+pathRevision(c.biasPaths)+".xisf";
         if(!fileExists(bp))return;
         const fp=direct(c.flatPaths)?resolveInputPath(c.flatPaths[0]):c.flatPaths.length>=3?masters+"master_flat_"+safeKey(job.filter)+"_"+flatMasterRevision(c)+".xisf":"";
         const k=JSON.stringify([job.filter,bp,fp]);
         if(!sets.has(k))sets.set(k,{filter:job.filter,bp:bp,fp:fp&&fileExists(fp)?fp:"",jobs:[]});
         sets.get(k).jobs.push(job);
      });
      const options=Array.from(sets.values());
      if(!options.length)throw Error("Supply a matching master bias or integrate at least three raw biases first.");
      const dlg=new Dialog;dlg.windowTitle="Flat response — one reference light per chunk";
      const which=new ComboBox(dlg);
      options.forEach(t=>which.addItem(t.filter+" • "+t.jobs.length+" chunks • "+t.jobs[0].jobId+(t.fp?" • saved flat":" • no saved flat")));
      which.currentItem=0;
      const info=new Label(dlg);info.text="Check edge brightness against bias-only calibration.\nCandidate flats use a sampled estimate. No changes to the plan.";
      const candidates=new CheckBox(dlg);candidates.text="Compare 5–30 candidate raw flats from one setup";
      function sync(){candidates.enabled=!!options[which.currentItem].fp;candidates.checked=!candidates.enabled;}
      which.onItemSelected=function(){sync();};sync();
      const run=new PushButton(dlg),cancel=new PushButton(dlg);run.text="Continue";cancel.text="Cancel";
      run.onClick=()=>dlg.done(StdDialogCode_Ok);cancel.onClick=()=>dlg.done(StdDialogCode_Cancel);
      const row=new HorizontalSizer;row.addStretch();row.add(cancel);row.add(run);
      dlg.sizer=new VerticalSizer;dlg.sizer.margin=12;dlg.sizer.spacing=8;
      [info,which,candidates,row].forEach(w=>dlg.sizer.add(w));dlg.adjustToContents();
      if(dlg.execute()!==StdDialogCode_Ok)return;
      const group=options[which.currentItem],jobs=group.jobs,files=[];
      if(candidates.checked||!group.fp){
         const picker=new OpenFileDialog;picker.multipleSelections=true;
         picker.filters=[["Raw flats","*.fit *.fits *.fts *.xisf"]];
         picker.caption="Choose 5–30 raw "+group.filter+" flats from one setup";
         if(!picker.execute())return;
         picker.fileNames.forEach(p=>files.push(path(p)));
         if(files.length<5||files.length>30||uniqueSorted(files).length!==files.length)throw Error("Select 5–30 unique flats.");
      }
      const start=Date.now(),tempDir=logDirectory(root,"internal/flat-test");
      const out=folder+"/AstroHog-FlatCheck-"+start+".json";
      if(fileExists(out))throw Error("Report name already in use.");
      const report={version:SCRIPT_VERSION,filter:group.filter,biasFile:group.bp,flatFile:group.fp||null,
         method:"One reference per chunk. Native bias-only and, if available, native bias plus saved flat; no dark. Candidate = median of normalized bias-subtracted raw flat grids. Edge % = outer ring vs central 5x5 on an 11x11 grid. Scene gradients remain. No change to pipeline calibration.",
         warnings:[],input:[],rows:[],status:"STARTED"};
      let shape=null,opened=0,arraysOnly=false;
      function tick(msg){ui.status_Label.text=msg;console.noteln(msg);processEvents();}
      function warn(msg){report.warnings.push(msg);console.warningln(msg);}
         function path(s){return String(s||"").split(String.fromCharCode(92)).join("/");}
   function base(s){return path(s).split("/").pop();}
   function median(input){
      const v=input.filter(Number.isFinite).sort((x,y)=>x-y),n=v.length;
      return n?(v[n>>1]+v[(n-1)>>1])/2:null;
   }
   function patch(im,x,y){
      const rect=new Rect(x-24,y-24,x+25,y+25);
      let buf,ret;
      if(!arraysOnly){
         buf=new Float64Array(2401);
         try{ret=im.getSamples(buf,rect,0);}catch(e){arraysOnly=true;}
      }
      if(arraysOnly){buf=[];ret=im.getSamples(buf,rect,0);}
      const data=ret&&typeof ret.length==="number"?ret:buf;
      if(data.length!==2401)throw Error("Unexpected sample count: "+data.length);
      const row=[];
      for(let a=0;a<49;a+=2)for(let b=0;b<49;b+=2)row.push(data[a*49+b]);
      return row;
   }
   function readGrid(file,meta){
      if(!File.exists(file))throw Error("File missing: "+base(file));
      const windows=ImageWindow.open(file);
      try{
         if(!windows||windows.length!==1)throw Error("Expected one image: "+base(file));
         if(meta)(windows[0].keywords||[]).forEach(function(kw){
            const key=kw.name.toUpperCase();
            if(["INSTRUME","IMAGETYP","FILTER","GAIN","OFFSET","XBINNING","YBINNING","EXPTIME","CCD-TEMP"].indexOf(key)>=0)
               meta[key]=String(kw.value).replace(/['"]/g,"").trim();
         });
         const im=windows[0].mainView.image;
         if(im.numberOfChannels!==1||im.width<600||im.height<600)throw Error("Expected a full-size mono frame: "+base(file));
         if(!shape)shape=[im.width,im.height];
         if(im.width!==shape[0]||im.height!==shape[1])throw Error("Different image dimensions: "+base(file));
         const grid=[];
         for(let y=0;y<11;y++){
            for(let x=0;x<11;x++)grid.push(patch(im,Math.floor((.05+.09*x)*im.width),Math.floor((.05+.09*y)*im.height)));
            if(y%4===0)processEvents();
         }
         return grid;
      }finally{
         (windows||[]).forEach(function(win){if(win&&!win.isNull)win.forceClose();});
         ++opened;processEvents();
         if(opened%4===0&&typeof gc==="function")gc();
      }
   }
   function profile(grid){
      if(!grid)return null;
      const m=grid.map(function(v){return median(v);}),outer=[],center=[];
      for(let i=0;i<121;i++){
         const r=Math.max(Math.abs(i%11-5),Math.abs(Math.floor(i/11)-5));
         if(!Number.isFinite(m[i])||m[i]<=0)continue;
         if(r===5)outer.push(m[i]);
         if(r<=2)center.push(m[i]);
      }
      const c=median(center),e=median(outer);
      if(center.length<20||outer.length<32||!(c>0&&e>0))return null;
      return {center:c,edge:e,edgePct:100*(e/c-1),grid:m};
   }

         let serial=0;
   function nativeProfile(file,bp,fp){
      const prefix="AHFC_"+start+"_"+(++serial)+"_";
      const name=base(file),output=tempDir+"/"+prefix+name.slice(0,name.lastIndexOf("."))+"_c.xisf";
      if(File.exists(output))throw Error("Temporary name already taken: "+output);
      const proc=new ImageCalibration;
      proc.targetFrames=[[true,file]];
      proc.masterBiasEnabled=true;
      proc.masterBiasPath=bp;
      proc.calibrateBias=false;
      proc.masterDarkEnabled=false;
      proc.optimizeDarks=false;
      proc.masterFlatEnabled=!!fp;
      proc.masterFlatPath=fp||"";
      proc.calibrateFlat=false;
      proc.evaluateNoise=false;
      if("evaluateSignal" in proc)proc.evaluateSignal=false;
      proc.outputDirectory=tempDir;
      proc.outputExtension=".xisf";
      proc.outputPrefix=prefix;
      proc.outputPostfix="_c";
      proc.outputSampleFormat=processEnum(ImageCalibration,"f32");
      proc.overwriteExistingFiles=false;
      proc.onError=processEnum(ImageCalibration,"Abort");
      proc.noGUIMessages=true;
      try{
         if(!proc.executeGlobal())throw Error("ImageCalibration failed or was canceled: "+name);
         if(!File.exists(output))throw Error("ImageCalibration did not create "+base(output));
         const stats=profile(readGrid(output));
         if(!stats)throw Error("Not enough positive background samples for "+name);
         return stats;
      }finally{
         if(File.exists(output)){
            try{File.remove(output);}catch(e){warn("Could not remove "+base(output)+": "+String(e));}
         }
      }
   }

      function candidate(bias){
         const curves=[],target=meta[jobs[0].lightPaths[0].toLowerCase()];
         let incomplete=false,exposure=null;
         files.forEach(function(f,i){
            tick("Sampling "+group.filter+" flat "+(i+1)+" / "+files.length);
            const tags={},raw=readGrid(f,tags);
            if(tags.IMAGETYP&&(!/flat/i.test(tags.IMAGETYP)||/dark|master/i.test(tags.IMAGETYP)))throw Error("Expected a raw flat: "+base(f));
            if(detectFilter(tags,f).name!==group.filter)throw Error("Wrong or missing filter for "+base(f));
            if(!tags.IMAGETYP)incomplete=true;
            if(tags.EXPTIME){if(exposure!==null&&Number(tags.EXPTIME)!==exposure)throw Error("Mixed flat exposure times.");exposure=Number(tags.EXPTIME);}
            if(tags.INSTRUME&&target.camera&&target.camera!=="UNKNOWN"&&tags.INSTRUME.toUpperCase()!==String(target.camera).toUpperCase())throw Error("Camera mismatch: "+base(f));
            [["GAIN","gain"],["OFFSET","offset"],["XBINNING","binX"],["YBINNING","binY"]].forEach(function(pair){
               const v=target[pair[1]],s=tags[pair[0]];
               if(!s||v==null){incomplete=true;return;}
               if(Number(v)!==Number(s))throw Error(pair[0]+" mismatch: "+base(f));
            });
            const stats=profile(raw.map((v,j)=>v.map((x,k)=>x-bias[j][k])));
            const clipped=raw.reduce((n,v)=>n+v.filter(x=>x>=.9999).length,0);
            if(clipped>75||!stats||stats.grid.some(x=>!(x>0)))throw Error("Invalid or clipped flat: "+base(f));
            curves.push(stats.grid.map(x=>x/stats.center));
            report.input.push({file:base(f),tags:tags,center:stats.center,edgePct:stats.edgePct,clippedSamples:clipped});
         });
         if(incomplete)warn("Some camera settings or frame types are missing; check the selected raw flats.");
         return curves[0].map((v,k)=>median(curves.map(c=>c[k])));
      }
      try{
         const bias=readGrid(group.bp);
         if(files.length)report.candidateGrid=candidate(bias);
         jobs.forEach(function(job,i){
            const ref=(job.processingResult||{}).originalReferencePath;
            const file=resolveInputPath(job.lightPaths.indexOf(ref)>=0?ref:job.lightPaths[Math.floor(job.lightPaths.length/2)]);
            tick("Flat response "+(i+1)+" / "+jobs.length+": "+job.jobId);
            if(!fileExists(file)){warn("Missing light: "+file);return;}
            const a=nativeProfile(file,group.bp,""),b=group.fp?nativeProfile(file,group.bp,group.fp):null;
            const c=report.candidateGrid?profile(a.grid.map((v,k)=>[v/report.candidateGrid[k]])):null;
            if(report.candidateGrid&&!c)throw Error("Insufficient candidate samples for "+job.jobId);
            report.rows.push({jobId:job.jobId,source:base(file),biasOnly:a,withFlat:b,candidateEstimate:c});
         });
         if(!report.rows.length)throw Error("No usable reference lights.");
         report.summary={};
         ["biasOnly","withFlat","candidateEstimate"].forEach(function(k){
            const values=report.rows.filter(r=>r[k]).map(r=>r[k].edgePct);
            if(values.length)report.summary[k]=median(values);
         });
         report.status=report.warnings.length?"PARTIAL":"COMPLETE";
      }catch(e){report.status="STOPPED";warn(String(e));}
      report.seconds=(Date.now()-start)/1000;saveJson(out,report);
      const labels={biasOnly:"Bias only",withFlat:"Saved flat",candidateEstimate:"Candidate (estimate)"};
      const lines=Object.keys(report.summary||{}).map(k=>labels[k]+": "+report.summary[k].toFixed(2)+"%");
      (new MessageBox(group.filter+" • "+report.status+" • median edge vs center\n"+lines.join("\n")+"\n"+report.warnings.slice(-1).join("")+"\n\n"+out,SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();
   }


   function coverageAuditPatch(image,x,y,radius) {
      const cx=Math.floor(x),cy=Math.floor(y);
      if(cx<0||cy<0||cx>=image.width||cy>=image.height)return {status:'OUTSIDE_IMAGE',x:x,y:y};
      const rect=new Rect(Math.max(0,cx-radius),Math.max(0,cy-radius),Math.min(image.width,cx+radius+1),Math.min(image.height,cy+radius+1));
      const data=Array.from(readImageSamples(image,rect,0));
      return {status:'SAMPLED',x:x,y:y,x0:rect.x0,y0:rect.y0,width:rect.x1-rect.x0,height:rect.y1-rect.y0,
         center:data[(cy-rect.y0)*(rect.x1-rect.x0)+cx-rect.x0],values:data.map(function(v){return isFinite(v)?v:null;})};
   }
   function runCoverageAudit(project,notify) {
      const output=projectOutputPath(project,'logs/AstroHog-Coverage-Diagnostic.json');
      const report={version:SCRIPT_VERSION,startedUtc:(new Date()).toISOString(),status:'RUNNING',
         instructions:'Private diagnostic. Check contents before sharing. Linear pixel patches are embedded row-major; null means nonfinite. No processing outputs were changed.',
         limitations:['Small-hole candidate sampling, not an exhaustive missing-data census.','Deleted projections are reported unavailable; not regenerated.',
            'WCS source patches use floor(pixel coordinate); reprojection kernels can use several neighbors.'],families:[],files:[],errors:[]};
      function checkpoint(){saveJson(output,report);}checkpoint();
      try {
         const state=readJson(projectOutputPath(project,'mosaic/mosaic-state.json'));
         if(!state.filters || !state.canvas)throw new Error('No saved mosaic state. Load the completed project folder.');
         const families=new Map(),familyOf={};
         state.filters.forEach(function(f){
            const family=f.commonColorFootprint||f.filter;
            const path=assertProjectOutputPath(project,f.commonSupportPath||f.coveragePath);
            familyOf[f.filter]=family;
            families.set(family,path);
         });
         if(!families.size)throw Error("No completed filters in the mosaic state.");
         families.forEach(function(path,family){
            let windows=[];
            try {
               if(!fileExists(path))throw new Error('Missing common support: '+path);
               if(notify)notify('Opening '+family+' coverage');windows=ImageWindow.open(path);
               if(windows.length!==1)throw new Error('Expected one support image');
               const scan=coverageHoleCandidates(windows[0].mainView.image,notify);
               if(scan.width!==state.canvas.width||scan.height!==state.canvas.height)throw new Error('Support/canvas dimensions differ');
               scan.family=family;scan.path=path;
               scan.points.forEach(function(p,i){p.id=family+'_'+(i+1);p.commonMask=coverageAuditPatch(windows[0].mainView.image,p.x,p.y,8);});report.families.push(scan);
            }catch(e){report.errors.push(String(e));}finally {windows.forEach(function(w){w.forceClose();});checkpoint();}
         });
         state.filters.forEach(function(filter){
            const name=String(filter.filter).toUpperCase(),family=familyOf[filter.filter];
            const found=report.families.filter(function(f){return f.family===family;})[0];
            if(!found||!found.points.length)return;let canvasMetadata=null;
            function inspect(path,stage,points,metadata,retainMetadata){
               const entry={filter:name,stage:stage,path:path,status:'MISSING',samples:[]};report.files.push(entry);let windows=[];
               try {
                  if(!path||!fileExists(path))return null;
                  if(notify)notify('Inspecting '+name+': '+stage);windows=ImageWindow.open(path);
                  if(windows.length!==1)throw new Error('Expected one image');
                  const image=windows[0].mainView.image;entry.width=image.width;entry.height=image.height;let sourceMetadata=metadata;
                  if(retainMetadata)sourceMetadata=requireAstrometry(windows[0]);
                  if(stage==='INTEGRATED_PANEL' && sourceMetadata && (image.width!==sourceMetadata.width||image.height!==sourceMetadata.height))throw new Error('Integrated/solved geometry differs; refusing source mapping');
                  const local=stage==="PROJECTED_SCIENCE"||stage==="PROJECTED_SUPPORT"?
                     projectionLocalRect(path,state.canvas.width,state.canvas.height):null;
                  if(local&&(local.width!==image.width||local.height!==image.height))throw Error("Panel projection dimensions differ from sidecar");
                  points.forEach(function(p){
                     let xy=new Point(p.x,p.y);
                     if(stage==='SOLVED_PANEL'||stage==='INTEGRATED_PANEL'){
                        if(!canvasMetadata||!sourceMetadata)throw new Error('Missing WCS for source-pixel mapping');
                        const sky=canvasMetadata.Convert_I_RD(xy);xy=sky?sourceMetadata.Convert_RD_I(sky):null;
                     }else if(local)xy=new Point(xy.x-local.x0,xy.y-local.y0);
                     else if(image.width!==state.canvas.width||image.height!==state.canvas.height)throw new Error('Canvas dimensions differ');
                     if(!xy||!isFinite(xy.x)||!isFinite(xy.y)){entry.samples.push({id:p.id,status:'UNMAPPABLE'});return;}
                     const patch=coverageAuditPatch(image,xy.x,xy.y,16);patch.id=p.id;entry.samples.push(patch);
                  });entry.status='READ';return sourceMetadata;
               }catch(e){entry.status='ERROR';entry.error=String(e);return null;}
               finally {windows.forEach(function(w){w.forceClose();});checkpoint();processEvents();}
            }
            const coverageIndex=report.files.length;inspect(filter.coveragePath,'FILTER_COVERAGE',found.points,null,false);
            const coverage=report.files[coverageIndex];
            const ids=coverage.samples.filter(function(p){return p.status==='SAMPLED'&&!(p.center>.5);}).map(function(p){return p.id;});
            const targets=found.points.filter(function(p){return ids.indexOf(p.id)>=0;});if(!targets.length)return;
            canvasMetadata=inspect(filter.masterPath,'UNCROPPED_MASTER',targets,null,true);if(filter.weightMapPath)inspect(filter.weightMapPath,'WEIGHT_SUM',targets,null,false);
            try {
               const marker=readJson(parentDirectory(filter.coveragePath)+'/final-master.json');
               if(JSON.stringify(marker.canvas)!==JSON.stringify(state.canvas))throw new Error('Marker canvas differs; refusing ambiguous panel mapping');
               (marker.solvedPaths||[]).forEach(function(path,i){
                  const metadata=inspect(path,'SOLVED_PANEL',targets,null,true),original=(marker.inputPaths||[])[i];
                  if(original && original!==path && metadata)inspect(original,'INTEGRATED_PANEL',targets,metadata,false);
                  const projected=(marker.projectionPaths||[])[i];inspect(projected,'PROJECTED_SCIENCE',targets,null,false);
                  inspect(projected?projected+'.support.xisf':null,'PROJECTED_SUPPORT',targets,null,false);
               });
            }catch(e){report.errors.push(name+': '+String(e));checkpoint();}
         });
         report.status=report.errors.length||report.files.some(function(f){return f.status==='ERROR'||f.status==='MISSING';})?'COMPLETE_WITH_GAPS':'COMPLETE';
      }catch(e){report.status='FAILED';report.errors.push(String(e));}
      report.completedUtc=(new Date()).toISOString();checkpoint();return {path:output,status:report.status};
   }
   PipelineDialog.prototype.diagnoseCoverageHoles=function(){
      if(!this.currentProjectDirectory){(new MessageBox('Select your completed project folder first.',SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();return;}
      const self=this;this.enabled=false;console.show();
      try {
         logDirectory(this.currentProjectDirectory);
         const result=runCoverageAudit(this.currentProjectDirectory,function(message){self.status_Label.text=message;});
         this.status_Label.text='Coverage diagnostic: '+result.status;
         (new MessageBox('Coverage diagnostic: '+result.status+'.\n\nReport:\n'+result.path,SCRIPT_NAME,StdIcon_Information,StdButton_Ok)).execute();
      }catch(e){(new MessageBox(String(e),SCRIPT_NAME,StdIcon_Error,StdButton_Ok)).execute();}finally{this.enabled=true;}
   };

   try {verifyHost();}
   catch(error){(new MessageBox(String(error),SCRIPT_NAME+" "+SCRIPT_VERSION,StdIcon_Error,StdButton_Ok)).execute();return;}
   // ==== HEADLESS AUTOMATION (not part of upstream; isolated block) ====
   // Active only when an args file is given as the first script argument
   // (PixInsight -r=<script>,<args.json>) or in env ASTROHOG_AUTOMATION.
   // args.json: {inputDir, projectDir, resultPath}. In --automation-mode a
   // MessageBox returns its FIRST listed button at once, which already gives
   // the wanted policy (run: Yes; no-preview build: Yes; finish without
   // panels: No = fail). Custom modal Dialogs would block, so they are stubbed.
   function automationArgsPath() {
      let p = "";
      try {const a = Runtime.jsArguments; if (a && a.length && /\.json$/i.test(a[0])) p = a[0];} catch (e) {}
      if (!p) try {p = System.getEnvironmentVariable("ASTROHOG_AUTOMATION") || "";} catch (e) {}
      return p && File.exists(p) ? p : "";
   }
   function runAutomation(dialog, argsPath) {
      const t0 = Date.now(), res = {status: "failed", error: "", scriptVersion: SCRIPT_VERSION, startedUtc: (new Date()).toISOString(),
         pixInsight: CoreApplication.versionMajor + "." + CoreApplication.versionMinor + "." + CoreApplication.versionRelease + "." + CoreApplication.versionRevision,
         inputFiles: 0, projectDir: "", mosaic: [], warnings: [], timingsMs: {}};
      let resultPath = "";
      const save = function () {if (resultPath) try {res.timingsMs.total = Date.now() - t0; File.writeTextFile(resultPath, JSON.stringify(res, null, 1));} catch (e) {}};
      try {
         const args = JSON.parse(File.readTextFile(argsPath));
         resultPath = args.resultPath; res.status = "running"; save();
         const inputDir = canonicalPath(args.inputDir), projectDir = canonicalPath(args.projectDir);
         res.projectDir = projectDir;
         // Custom modal dialogs cannot be answered headless: skip framing preview, withhold isolated panels,
         // and answer pre-stack Blink as the 60 s "proceed through bad images" timeout would (skip flagged lights).
         previewFraming = function () {return true;};
         askForOmission = function () {return false;};
         PipelineDialog.prototype.reviewSubframes = function (ids, failures, prestack) {
            if (!ids || !prestack || !this.currentManifest) return false;
            const skip = [];
            this.currentManifest.integrationPlan.filter(function (j) {return ids.indexOf(j.jobId) >= 0;}).forEach(function (j) {
               reviewFrameRows(j, failures && failures[j.jobId]).forEach(function (r) {if (r.reason) skip.push(r.path);});
            });
            return skip.length ? {skip: skip} : false;
         };
         // Optional VizieR mirror for the ImageSolver catalog queries (default server is read from the user's ImageSolver settings).
         if (args.vizierServer) Settings.write("ImageSolver/solver/vizierServer", DataType.UTF16String, args.vizierServer);
         dialog.autoBlink_CheckBox.checked = false; dialog.proceedBad_CheckBox.checked = true; dialog.autoOpen_CheckBox.checked = false;
         if (!File.directoryExists(inputDir)) throw Error("Input directory missing: " + inputDir);
         ensureDirectory(projectDir); dialog.project_Edit.text = projectDir;
         const tScan = Date.now();
         if (args.resume) {
            // Continue a saved plan; completed deterministic outputs are reused by the script.
            if (dialog.loadProjectDirectory(projectDir, true) !== true) throw Error("No saved project to resume in " + projectDir);
            res.inputFiles = dialog.inputFiles.length;
         } else {
            // Same path as the "add folder" button: classification of lights/calibration is the script's own.
            const found = []; discoverFiles(inputDir, found);
            dialog.rootFolders = uniqueSorted(dialog.rootFolders.concat([inputDir]));
            dialog.addInputFiles(uniqueSorted(found), null, inputDir);
            res.inputFiles = dialog.inputFiles.length;
            if (!res.inputFiles) throw Error("No usable FITS/XISF files found under " + inputDir);
            dialog.scanAndSave();
         }
         res.timingsMs.scan = Date.now() - tScan;
         if (!dialog.currentManifest) throw Error("Planning failed: " + ((betaRun && betaRun.error && betaRun.error.message) || "no plan saved"));
         if (!dialog.run_Button.enabled) throw Error("Plan not runnable: " + JSON.stringify(includedIntegrationJobs(dialog.currentManifest).map(function (j) {return [j.jobId, j.status];})));
         const tRun = Date.now();
         dialog.runProcessingPlan();
         res.timingsMs.process = Date.now() - tRun;
         const m = dialog.currentManifest, mosaic = m && m.mosaic;
         res.state = betaRun && betaRun.state;
         if (mosaic) res.mosaic = (mosaic.filters || []).concat(mosaic.colorMasters || []).map(function (x) {return {filter: x.filter, path: x.masterPath};});
         const omitted = ((mosaic && mosaic.omittedUnsolvedPanels) || []).concat((mosaic && mosaic.omittedPhotometryPanels) || []);
         if (!mosaic || mosaic.status !== "COMPLETE")
            throw Error((betaRun && betaRun.error && betaRun.error.message) || (m && m.processing && m.processing.lastError) || ("Mosaic not completed; state " + res.state));
         if (omitted.length || (m.excludedGroupKeys || []).length)
            throw Error("Partial mosaic rejected: omitted panels " + omitted.map(function (p) {return p.jobId;}).join(",") + "; excluded groups " + (m.excludedGroupKeys || []).length);
         res.status = "success";
      } catch (e) {
         res.status = "failed"; res.error = String(e) + (e && e.stack ? "\n" + e.stack : "");
      } finally {
         save();
      }
   }
   // ==== END HEADLESS AUTOMATION ====
   const dialog = new PipelineDialog;
   const automationArgs = automationArgsPath();
   try{if(automationArgs)runAutomation(dialog,automationArgs);else dialog.execute();}finally{if(perfSession)perfStop();}
})();
