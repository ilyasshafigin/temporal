#!/usr/bin/env node
/**
 * Convert JSCAD files to STL with higher arc resolution
 *
 * The default JSCAD arc resolution can produce visible facets on large arcs.
 * This script adds segment counts to arc commands before conversion.
 *
 * All STLs are processed through OpenSCAD to clean up the mesh and written as
 * binary STL, which is about a third the size of OpenSCAD's ASCII default and
 * reads identically in every slicer.
 * Files ending in _m_right are also mirrored to produce the right-hand STL.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFileSync } = require('child_process');
const { promisify } = require('util');
const { glob } = require('glob');
const yaml = require('js-yaml');
const { unit } = require('./ergogen_config');

const execAsync = promisify(exec);

function getArcSegments(radius) {
  const arcSegmentsBase = 10;
  const arcSegmentsMult = 10;

  return arcSegmentsBase + Math.ceil(radius * arcSegmentsMult);
}

async function processSTL(inputPath, outputPath, mirror = false) {
  const transform = mirror ? 'mirror([1, 0, 0])' : '';
  const scadContent = `${transform} import("${inputPath}", convexity=10);`;
  const scadPath = inputPath.replace('.stl', '_process.scad');
  fs.writeFileSync(scadPath, scadContent);
  try {
    await execAsync(`openscad --export-format binstl -o "${outputPath}" "${scadPath}"`);
  } finally {
    fs.unlinkSync(scadPath);
  }
}

// Parts that fit either hand, so they are not foldered by key count
const SHARED_PARTS = new Set(['mcu_cover', 'mcu_cover_blank', 'mcu_cover_large']);

/**
 * Where a case STL belongs under cases/. Half-cases are foldered by key count, which
 * with the kickstand choice is all that separates them. Shared parts stay at the top.
 */
function outputRelPath(baseName) {
  const variant = baseName.match(/^temporal_(38|42)_(?:(kickstand)_)?(left|m_right)$/);

  if (variant) {
    const [, count, kickstand, hand] = variant;
    const side = hand === 'm_right' ? 'right' : 'left';
    return path.join(count, `${kickstand ? 'kickstand_' : ''}${side}.stl`);
  }

  const plate = baseName.match(/^top_plate_(38|42)$/);

  if (plate) {
    return path.join(plate[1], 'top_plate_left.stl');
  }

  if (SHARED_PARTS.has(baseName)) {
    return `${baseName}.stl`;
  }

  console.error(`Error: no cases/ path for "${baseName}"`);
  console.error('Add it to outputRelPath in scripts/convert_jscad.js, or to SHARED_PARTS if it fits both hands.');
  process.exit(1);
}

// Use the same unrounded point positions and tags as the Ergogen outlines.
function switchPoints() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'temporal-plate-points-'));
  try {
    execFileSync(path.join(__dirname, '..', 'node_modules', '.bin', 'ergogen'), [
      path.join(__dirname, '..', 'ergogen'), '-o', tmp, '--debug'
    ], { stdio: 'pipe' });
    return Object.values(yaml.load(fs.readFileSync(path.join(tmp, 'points', 'points.yaml'), 'utf8')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function addPlateReliefs(content, count, points) {
  const selected = points.filter(point => {
    const tags = point.meta.tags || [];
    return tags.includes('key') && (count === '42' || !tags.includes('extra'));
  });
  if (!selected.length) throw new Error(`No switch points for ${count}-key plate`);

  // The sloping edge passes through (halfWidth + depth, 0) and
  // (halfWidth, depth). Extend it slightly into the opening and below the
  // bottom so the Boolean never shares a face with the original plate.
  const halfWidth = unit('plug_w') / 2;
  const depth = unit('plate_relief_depth');
  const length = unit('plate_relief_length');
  const eps = 0.0001;
  const transforms = selected.map(({ x, y, r }) =>
    `  cutters.push(wedge.rotateZ(${r}).translate([${x}, ${y}, 0]));\n` +
    `  cutters.push(wedge.mirroredX().rotateZ(${r}).translate([${x}, ${y}, 0]));`
  ).join('\n');
  return content.replace(/function main\(\)\s*\{/, 'function originalMain() {') + `
function main() {
  const wedge = CAG.fromPoints([
    [${halfWidth - eps}, ${-eps}],
    [${halfWidth + depth + eps}, ${-eps}],
    [${halfWidth - eps}, ${depth + eps}]
  ]).extrude({offset: [0, 0, ${length}]}).rotateX(90).translate([0, ${length / 2}, 0]);
  const cutters = [];
${transforms}
  return originalMain().subtract(union(cutters));
}
`;
}

async function main() {
  const casesDir = path.join(__dirname, '..', 'cases');
  const jscadDir = path.join(__dirname, '..', 'ergogen', 'output', 'cases');

  if (!fs.existsSync(casesDir)) {
    fs.mkdirSync(casesDir, { recursive: true });
  }

  // Skip this script's own patched copies. Ergogen never writes them, but an
  // interrupted run leaves them behind and they would be converted as cases.
  const jscadFiles = await glob('*.jscad', { cwd: jscadDir, ignore: '*_hires.jscad' });

  if (jscadFiles.length === 0) {
    console.error(`No JSCAD files found in ${jscadDir}`);
    console.error("Run 'npm run gen' first to generate case files");
    process.exit(1);
  }

  const points = jscadFiles.some(file => /^top_plate_(38|42)\.jscad$/.test(file))
    ? switchPoints() : [];
  let failed = 0;

  const conversions = jscadFiles.map(async (file) => {
    const inputPath = path.join(jscadDir, file);
    const baseName = file.replace('.jscad', '');
    const needsMirroring = baseName.endsWith('_m_right');

    const outputName = outputRelPath(baseName);
    const outputPath = path.join(casesDir, outputName);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });

    let content = fs.readFileSync(inputPath, 'utf8');

    // Add resolution to .appendArc() calls
    content = content.replace(
      /\.appendArc\(\[([^\]]+)\],\{"radius":([^,]+),"clockwise":(true|false),"large":(true|false)\}\)/g,
      (match, endpoint, radius, clockwise, large) => {
        const resolution = getArcSegments(parseFloat(radius));
        return `.appendArc([${endpoint}],{"radius":${radius},"clockwise":${clockwise},"large":${large},"resolution":${resolution}})`;
      }
    );

    const plate = baseName.match(/^top_plate_(38|42)$/);
    if (plate) content = addPlateReliefs(content, plate[1], points);

    // Add resolution to CSG.Path2D.arc() calls (initial arcs that start paths)
    content = content.replace(
      /CSG\.Path2D\.arc\(\{"center":\[([^\]]+)\],"radius":([^,]+),"startangle":([^,]+),"endangle":([^}]+)\}\)/g,
      (match, center, radius, startangle, endangle) => {
        const resolution = getArcSegments(parseFloat(radius));
        return `CSG.Path2D.arc({"center":[${center}],"radius":${radius},"startangle":${startangle},"endangle":${endangle},"resolution":${resolution}})`;
      }
    );

    // Add resolution to CAG.circle() calls
    content = content.replace(
      /CAG\.circle\(\{"center":\[([^\]]+)\],"radius":([^}]+)\}\)/g,
      (match, center, radius) => {
        const resolution = getArcSegments(parseFloat(radius));
        return `CAG.circle({"center":[${center}],"radius":${radius},"resolution":${resolution}})`;
      }
    );

    const patchedPath = inputPath.replace('.jscad', '_hires.jscad');
    fs.writeFileSync(patchedPath, content);

    try {
      const tempPath = path.join(casesDir, baseName + '_temp.stl');
      // Binary quantization avoids additional degenerate cap faces on plates
      // and the blank MCU cover.
      // Other parts retain their existing ASCII conversion path.
      const format = plate || baseName === 'mcu_cover_blank' ? 'stlb' : 'stla';
      await execAsync(`npx @jscad/cli "${patchedPath}" -of ${format} -o "${tempPath}"`);

      if (plate) {
        await processSTL(tempPath, outputPath);
        const rightPath = path.join(casesDir, plate[1], 'top_plate_right.stl');
        await processSTL(tempPath, rightPath, true);
        console.log(`✓ Converted ${file} -> ${plate[1]}/top_plate_right.stl`);
      } else {
        await processSTL(tempPath, outputPath, needsMirroring);
      }
      fs.unlinkSync(tempPath);

      console.log(`✓ Converted ${file} -> ${outputName}`);
    } catch (error) {
      console.error(`✗ Failed to convert ${file}:`, error.message);
      failed++;
    } finally {
      fs.unlinkSync(patchedPath);
    }
  });

  await Promise.all(conversions);

  if (failed > 0) {
    console.error(`Error: ${failed} of ${jscadFiles.length} cases failed to convert`);
    process.exit(1);
  }

  // Remove only the superseded files after every conversion has succeeded.
  for (const count of ['38', '42']) {
    if (jscadFiles.includes(`top_plate_${count}.jscad`)) {
      fs.rmSync(path.join(casesDir, count, 'top_plate.stl'), { force: true });
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
