// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

// Build-time codegen: parse IShapeFactory plus the IShape/ICurve/ISurface interface
// families from core's TypeScript source and emit the AI-facing capability catalog
// (packages/ai/src/tools/capabilities.generated.ts), including the query API doc that
// backs the "shape-query" skill. Zero hand-maintained capability metadata — the real
// source is the single truth.
//
// Run: npm run generate:capabilities (or node scripts/generate-shape-capabilities.mjs).
// `packages/ai/test/capabilitiesFreshness.test.ts` re-runs this script and fails when the
// checked-in file is stale, so an edit to core's shape API cannot silently leave the model
// with an outdated catalog.
//
// Runs on the TypeScript 7 compiler (`typescript/unstable/sync`): TS 7 is the native Go port
// and no longer ships the classic Compiler API (`createProgram`, `Program.getTypeChecker`),
// but its replacement exposes the same checker surface this script needs (`getTypeAtLocation`,
// `typeToString`, `getReturnTypeOfSignature`, ...) against a project loaded by the compiler
// itself. That API is marked unstable — if a TS 7.x upgrade moves it, this script fails to
// import and the freshness test reports it, rather than silently emitting an old catalog.

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    isGetAccessorDeclaration,
    isIdentifier,
    isInterfaceDeclaration,
    isMethodSignatureDeclaration,
    isObjectBindingPattern,
    isPropertySignatureDeclaration,
} from "typescript/unstable/ast/is";
import { API, SignatureKind, TypeFlags } from "typescript/unstable/sync";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const factoryPath = resolve(root, "packages/core/src/shape/shapeFactory.ts");
const outPath = resolve(root, "packages/ai/src/tools/capabilities.generated.ts");

// Interface family -> query owner prefix. Shape-family owners are validated at runtime
// against ShapeTypes bit flags; concrete curve owners (runtimeTypes) against curveType.
// Abstract owners (curve/conic/boundedCurve/...) pass the kind check only — sub-interface
// members are not flattened into concrete owners, the doc explains the hierarchy.
const QUERY_SOURCES = [
    {
        file: "packages/core/src/shape/shape.ts",
        family: "shape",
        owners: {
            IShape: "shape",
            IVertex: "vertex",
            IEdge: "edge",
            IWire: "wire",
            IFace: "face",
            IShell: "shell",
            ISolid: "solid",
        },
    },
    {
        file: "packages/core/src/shape/curve.ts",
        family: "curve",
        owners: {
            ICurve: "curve",
            ILine: "line",
            IConic: "conic",
            ICircle: "circle",
            IEllipse: "ellipse",
            IHyperbola: "hyperbola",
            IParabola: "parabola",
            IBoundedCurve: "boundedCurve",
            IBezierCurve: "bezierCurve",
            IBSplineCurve: "bsplineCurve",
            ITrimmedCurve: "trimmedCurve",
            IOffsetCurve: "offsetCurve",
            IComplexCurve: "complexCurve",
        },
        runtimeTypes: {
            line: "line",
            circle: "circle",
            ellipse: "ellipse",
            hyperbola: "hyperbola",
            parabola: "parabola",
            bezierCurve: "bezierCurve",
            bsplineCurve: "bsplineCurve",
            trimmedCurve: "trimmedCurve",
            offsetCurve: "offsetCurve",
        },
    },
    {
        file: "packages/core/src/shape/surface.ts",
        family: "surface",
        owners: {
            ISurface: "surface",
            IPlateSurface: "plateSurface",
            IBoundedSurface: "boundedSurface",
            IElementarySurface: "elementarySurface",
            IOffsetSurface: "offsetSurface",
            ISweptSurface: "sweptSurface",
            ICompositeSurface: "compositeSurface",
            IBSplineSurface: "bsplineSurface",
            IBezierSurface: "bezierSurface",
            IRectangularTrimmedSurface: "rectangularTrimmedSurface",
            IConicalSurface: "conicalSurface",
            ICylindricalSurface: "cylindricalSurface",
            IPlaneSurface: "planeSurface",
            ISphericalSurface: "sphericalSurface",
            IToroidalSurface: "toroidalSurface",
            ISurfaceOfLinearExtrusion: "linearExtrusionSurface",
            ISurfaceOfRevolution: "revolutionSurface",
        },
    },
];

// Named alias types the checker prints unexpanded when they sit in a union (an optional
// `mode?: OffsetMode` prints as `OffsetMode | undefined`) — inline their values here.
const ENUM_VALUES = {
    Continuity: ["c0", "g1", "c1", "g2", "c2", "c3", "cn"],
    JoinType: ["arc", "tangent", "intersection"],
    OffsetMode: ["skin", "pipe", "rectoVerso"],
};

// Factory methods hidden from the AI catalog. fuse IS booleanFuse underneath, but unlike
// booleanFuse it is not an edit op: its input nodes stay in the scene, leaving overlapping
// duplicate solids. booleanFuse covers the use case without the foot-gun. glueShapes only
// fuses faces that share geometry; volume-interfering inputs come back as an unmerged
// compound reported as success, which reads as "the solids fused" — booleanFuse is the
// op with that semantics.
const FACTORY_EXCLUDES = new Set(["fuse", "glueShapes"]);

// Interface members hidden from the AI catalog. `shape.hasMesh` is a renderer-side flag — whether a
// tessellation is already installed — and says nothing about the geometry the model reasons about.
const QUERY_EXCLUDES = new Set(["shape.hasMesh", "shape.kernelBoundingBox"]);

// Named type aliases the checker prints unexpanded — inline their values so the AI knows
// what to compare query results against.
const KNOWN_RETURN_ALIASES = {
    CurveType:
        '"line" | "circle" | "ellipse" | "hyperbola" | "parabola" | "bezierCurve" | "bsplineCurve" | "offsetCurve" | "otherCurve" | "trimmedCurve"',
    Orientation: '"forward" | "reversed" | "internal" | "external"',
    ShapeType:
        '"shape" | "compound" | "compoundSolid" | "solid" | "shell" | "face" | "wire" | "edge" | "vertex"',
};

const SINGLE_SHAPE = new Set([
    "IShape",
    "ISolid",
    "IEdge",
    "IFace",
    "IWire",
    "IVertex",
    "ICompound",
    "ICompoundSolid",
    "IShell",
]);

// Only types that actually appear in parameter positions need listing here — return types
// are classified by the checker against all interface names collected from the sources.
const CURVE_TYPES = new Set(["ICurve"]);

// Class instances whose own data properties serialize cleanly to JSON.
const JSON_OK_CLASSES = new Set([
    "XYZ",
    "XYZLike",
    "BoundingBox",
    "OrientedBoundingBox",
    "Plane",
    "Line",
    "Ax3",
    "Matrix4",
]);

const RETURN_KINDS = {
    ISolid: "solid",
    IEdge: "edge",
    IWire: "wire",
    IFace: "face",
    ICompound: "compound",
    ICompoundSolid: "compound",
    IShell: "shell",
    IVertex: "vertex",
    IShape: "shape",
};

/** Classify a parameter type string; returns { kind, enum? } or null if unusable. */
function classifyParam(raw) {
    const typeStr = raw.replace(/ \| undefined$/, "");
    if (typeStr === "number") return { kind: "number" };
    if (typeStr === "boolean") return { kind: "boolean" };
    if (typeStr === "string") return { kind: "string" };
    if (typeStr === "number[]") return { kind: "numberArray" };
    if (typeStr === "XYZLike" || typeStr === "XYZ") return { kind: "xyz" };
    if (typeStr === "XYZLike[]" || typeStr === "XYZ[]") return { kind: "xyzArray" };
    if (typeStr === "Plane") return { kind: "plane" };
    if (typeStr === "Line") return { kind: "line" };
    if (typeStr === "ShapeType") return { kind: "shapeType" };
    if (CURVE_TYPES.has(typeStr)) return { kind: "curveRef" };
    if (SINGLE_SHAPE.has(typeStr)) return { kind: "ref" };
    if (ENUM_VALUES[typeStr]) return { kind: "enum", enum: ENUM_VALUES[typeStr] };

    // Union of string literals, e.g. "c0" | "g1" | "c1" (Continuity) or "arc" | "tangent".
    if (/^"[^"]*"( \| "[^"]*")*$/.test(typeStr)) {
        return { kind: "enum", enum: typeStr.split(" | ").map((s) => s.replace(/"/g, "")) };
    }

    return classifyUnionParam(typeStr);
}

/** Union-typed parameters: shape unions, ref-or-geometry literals and shape arrays. */
function classifyUnionParam(typeStr) {
    const unionParts = typeStr.split(" | ");

    // Union of single shapes, e.g. IWire | IEdge (a curve that is one of several kinds).
    if (unionParts.every((t) => SINGLE_SHAPE.has(t))) {
        return { kind: "ref" };
    }

    // Geometry ref or an inline line, e.g. IEdge | Line, ICurve | Line.
    if (
        unionParts.includes("Line") &&
        unionParts.every((t) => t === "Line" || SINGLE_SHAPE.has(t) || CURVE_TYPES.has(t))
    ) {
        return { kind: "refOrLine" };
    }

    // Shape ref or an inline plane, e.g. IShape | Plane.
    if (unionParts.includes("Plane") && unionParts.every((t) => t === "Plane" || SINGLE_SHAPE.has(t))) {
        return { kind: "refOrPlane" };
    }

    if (typeStr.endsWith("[]")) {
        const inner = typeStr.slice(0, -2).replace(/^\(|\)$/g, "");
        if (inner.split(" | ").every((t) => SINGLE_SHAPE.has(t))) {
            return { kind: "refArray" };
        }
    }

    return null;
}

function classifyReturn(typeStr) {
    const m = typeStr.match(/^Result<([^,>]+)/);
    const inner = m ? m[1] : typeStr;
    // { shape: IShape; ... } — node created from .shape, array extras reported as refs.
    if (inner.startsWith("{")) {
        const shapeProp = inner.match(/shape:\s*(\w+)/);
        return shapeProp && RETURN_KINDS[shapeProp[1]] ? "shapeWithData" : null;
    }
    if (inner.includes("[]")) return null; // array results are not node-wrappable
    return RETURN_KINDS[inner] ?? null;
}

/** Names of every interface declared in each shape source file (for return-type routing). */
function collectInterfaceNames(program) {
    const names = { shape: new Set(), curve: new Set(), surface: new Set() };
    for (const { file } of QUERY_SOURCES) {
        const sf = program.getSourceFile(resolve(root, file));
        const bucket = file.endsWith("shape.ts")
            ? names.shape
            : file.endsWith("curve.ts")
              ? names.curve
              : names.surface;
        for (const stmt of sf.statements) {
            if (isInterfaceDeclaration(stmt)) bucket.add(stmt.name.text);
        }
    }
    return names;
}

function makeQueryReturnClassifier(checker, ifaceNames) {
    const isJson = (type, depth) => {
        if (depth > 8) return false;
        if (
            type.flags &
            (TypeFlags.Number |
                TypeFlags.String |
                TypeFlags.Boolean |
                TypeFlags.NumberLiteral |
                TypeFlags.StringLiteral |
                TypeFlags.BooleanLiteral)
        ) {
            return true;
        }
        const name = type.getSymbol()?.name;
        if (name && JSON_OK_CLASSES.has(name)) return true;
        if (type.isUnionType()) {
            return type.getTypes().every((t) => t.flags & TypeFlags.Undefined || isJson(t, depth + 1));
        }
        if (type.isIntersectionType()) {
            return type.getTypes().every((t) => isJson(t, depth + 1));
        }
        if (checker.isArrayType(type) || checker.isTupleType(type)) {
            return checker.getTypeArguments(type).every((t) => isJson(t, depth + 1));
        }
        if (type.flags & TypeFlags.Object) {
            // Named classes/interfaces (Matrix4, EdgeMeshData, geometry objects, ...) are
            // only allowed via the whitelist above; anonymous object types walk members.
            if (type.isClassOrInterface()) return false;
            if (
                checker.getSignaturesOfType(type, SignatureKind.Call).length ||
                checker.getSignaturesOfType(type, SignatureKind.Construct).length
            ) {
                return false;
            }
            const props = checker.getPropertiesOfType(type);
            if (!props.length) return false;
            return props.every((p) => {
                const propType = checker.getTypeOfSymbol(p);
                // A method signature is not data: its own type is callable.
                if (!propType || checker.getSignaturesOfType(propType, SignatureKind.Call).length)
                    return false;
                return isJson(propType, depth + 1);
            });
        }
        return false;
    };

    const isShapeArray = (type) => {
        if (!checker.isArrayType(type)) return false;
        const [arg] = checker.getTypeArguments(type);
        const name = arg?.getSymbol()?.name;
        return name ? ifaceNames.shape.has(name) : false;
    };

    /** Returns { kind } or null. Result<T, E> is unwrapped (the engine handles it at runtime). */
    return (type) => {
        let t = type;
        if (t.isUnionType()) {
            const parts = t.getTypes().filter((x) => !(x.flags & TypeFlags.Undefined));
            if (parts.length === 1) t = parts[0];
        }
        if (t.flags & TypeFlags.Void) return { kind: "mutate" };
        let name = t.getSymbol()?.name ?? t.getAliasSymbol()?.name;
        if (name === "Result") {
            [t] = checker.getTypeArguments(t);
            if (!t) return null;
            name = t.getSymbol()?.name ?? t.getAliasSymbol()?.name;
        }
        // A shape's `shapeType` is a numeric bit flag at runtime, while the doc hands the model
        // the name union — the engine decodes it, so the model can compare names directly.
        if (name === "ShapeType") return { kind: "shapeType" };
        if (name && ifaceNames.curve.has(name)) return { kind: "curveRef" };
        if (name && ifaceNames.surface.has(name)) return { kind: "surfaceRef" };
        if (name && ifaceNames.shape.has(name)) return { kind: "shapeRef" };
        if (isShapeArray(t)) return { kind: "refList" };
        if (isJson(t, 0)) return { kind: "data" };
        return null;
    };
}

function collectFactoryCapabilities(program, checker, skipped) {
    const sf = program.getSourceFile(factoryPath);
    const capabilities = [];
    for (const stmt of sf.statements) {
        if (!isInterfaceDeclaration(stmt) || stmt.name.text !== "IShapeFactory") continue;

        for (const member of stmt.members) {
            if (!isMethodSignatureDeclaration(member)) continue;
            const method = member.name.text;
            if (FACTORY_EXCLUDES.has(method)) {
                skipped.push(`${method} (intentionally excluded, see FACTORY_EXCLUDES)`);
                continue;
            }

            const params = classifyParams(member, checker, `${method}()`, skipped);
            if (!params) continue;

            const sig = checker.getSignatureFromDeclaration(member);
            const returnType = sig && checker.getReturnTypeOfSignature(sig);
            if (!returnType) {
                skipped.push(`${method} -> <unresolved signature>`);
                continue;
            }
            const returnStr = checker.typeToString(returnType);
            const returnKind = classifyReturn(returnStr);
            if (!returnKind) {
                skipped.push(`${method} -> ${returnStr}`);
                continue;
            }

            capabilities.push({ method, returnKind, params });
        }
    }
    return capabilities;
}

function classifyParams(member, checker, context, skipped) {
    const params = [];
    for (const p of member.parameters ?? []) {
        const name = isIdentifier(p.name)
            ? p.name.text
            : isObjectBindingPattern(p.name)
              ? p.name.elements.map((e) => e.name.text).join(",")
              : String(p.name.text ?? "<pattern>");
        const paramType = checker.getTypeAtLocation(p);
        if (!paramType) {
            skipped.push(`${context}(${name}: <unresolved type>)`);
            return null;
        }
        const typeStr = checker.typeToString(paramType);
        const cls = classifyParam(typeStr);
        if (!cls) {
            skipped.push(`${context}(${name}: ${typeStr})`);
            return null;
        }
        params.push({ name, kind: cls.kind, enum: cls.enum, required: !p.questionToken });
    }
    return params;
}

function collectQueryCapabilities(program, checker, skipped) {
    const classifyQueryReturn = makeQueryReturnClassifier(checker, collectInterfaceNames(program));
    const capabilities = [];
    const seen = new Set();

    for (const { file, family, owners, runtimeTypes } of QUERY_SOURCES) {
        const sf = program.getSourceFile(resolve(root, file));
        for (const stmt of sf.statements) {
            if (!isInterfaceDeclaration(stmt)) continue;
            const owner = owners[stmt.name.text];
            if (!owner) continue;

            for (const member of stmt.members) {
                const name =
                    isMethodSignatureDeclaration(member) ||
                    isPropertySignatureDeclaration(member) ||
                    isGetAccessorDeclaration(member)
                        ? member.name.text
                        : null;
                if (name === null) continue;
                const method = `${owner}.${name}`;
                if (QUERY_EXCLUDES.has(method)) {
                    skipped.push(`${method} (intentionally excluded, see QUERY_EXCLUDES)`);
                    continue;
                }
                if (seen.has(method)) continue;

                const cap = classifyQueryMember(
                    member,
                    checker,
                    { method, name, owner, family, runtimeType: runtimeTypes?.[owner] },
                    classifyQueryReturn,
                    skipped,
                );
                if (!cap) continue;
                seen.add(method);
                capabilities.push(cap);
            }
        }
    }
    return capabilities;
}

/** Classify one interface member into a query capability; returns null when unusable. */
function classifyQueryMember(member, checker, base, classifyQueryReturn, skipped) {
    const params = classifyParams(member, checker, base.method, skipped) ?? null;
    if (!params) return null;

    let type;
    let returnStr;
    if (isMethodSignatureDeclaration(member)) {
        const sig = checker.getSignatureFromDeclaration(member);
        type = sig && checker.getReturnTypeOfSignature(sig);
        if (!type) {
            skipped.push(`${base.method} -> <unresolved signature>`);
            return null;
        }
        returnStr = checker.typeToString(type);
    } else {
        type = checker.getTypeAtLocation(member);
        if (!type) {
            skipped.push(`${base.method} -> <unresolved type>`);
            return null;
        }
        returnStr = checker.typeToString(type);
    }
    const cls = classifyQueryReturn(type);
    if (!cls) {
        skipped.push(`${base.method} -> ${returnStr}`);
        return null;
    }

    return { ...base, returnKind: cls.kind, params, returnStr };
}

const kindLine = (p) => {
    const base = `{ name: ${JSON.stringify(p.name)}, kind: ${JSON.stringify(p.kind)}`;
    const extra = [];
    if (p.enum) extra.push(`enum: ${JSON.stringify(p.enum)}`);
    if (!p.required) extra.push("required: false");
    return extra.length ? `${base}, ${extra.join(", ")} }` : `${base} }`;
};

const paramList = (params) =>
    params
        .map(
            (p) =>
                `${p.name}: ${p.kind === "enum" && p.enum ? p.enum.join("|") : p.kind}${p.required ? "" : "?"}`,
        )
        .join(", ");

function queryDocLine(c) {
    const returnStr = KNOWN_RETURN_ALIASES[c.returnStr] ?? c.returnStr;
    const returns =
        c.returnKind === "data" || c.returnKind === "shapeType"
            ? returnStr.length > 140
                ? "object (JSON)"
                : returnStr.replace(/\s+/g, " ")
            : c.returnKind === "refList"
              ? "{ count, refs } — also registers sub-shape refs <id>#0..n"
              : c.returnKind === "mutate"
                ? "null — mutates the target ref's geometry in place (re-applied on ref refresh)"
                : `${c.returnKind.replace("Ref", "")} ref (registered under the op id)`;
    return `${c.method}(target${c.params.length ? `, ${paramList(c.params)}` : ""}) -> ${returns}`;
}

function main() {
    // The compiler hosts the project itself, so the sources are resolved through the repo's
    // tsconfig (module + path resolution as the build sees it) rather than an ad-hoc file list.
    const sources = [factoryPath, ...QUERY_SOURCES.map((s) => resolve(root, s.file))];
    const api = new API({ cwd: root });
    let capabilities;
    let queries;
    let skipped;
    try {
        const snapshot = api.updateSnapshot({ openFiles: sources });
        const project = snapshot.getDefaultProjectForFile(factoryPath);
        if (!project) {
            throw new Error(`no TypeScript project found for ${factoryPath}`);
        }
        const program = project.program;
        const checker = project.checker;

        skipped = [];
        capabilities = collectFactoryCapabilities(program, checker, skipped);
        queries = collectQueryCapabilities(program, checker, skipped);
    } finally {
        api.close();
    }

    writeFileSync(outPath, renderGenerated(capabilities, queries));
    formatGenerated();

    console.log(`generated ${capabilities.length} capabilities, ${queries.length} queries -> ${outPath}`);
    if (skipped.length) {
        console.log(`skipped ${skipped.length} (unusable for AI):`);
        skipped.forEach((s) => {
            console.log(`  - ${s}`);
        });
    }
}

/** Keep the generated file biome-clean so regeneration never produces format diffs. */
function formatGenerated() {
    const fmt = spawnSync("npx", ["biome", "format", "--write", outPath], { stdio: "inherit" });
    if (fmt.status !== 0) {
        console.warn("warning: biome format failed; the generated file may not match repo formatting");
    }
}

function renderQueryEntry(c) {
    const params = c.params.length ? `\n        ${c.params.map(kindLine).join(",\n        ")}\n    ` : "";
    const runtimeType = c.runtimeType ? ` runtimeType: ${JSON.stringify(c.runtimeType)},` : "";
    return `    { method: ${JSON.stringify(c.method)}, name: ${JSON.stringify(c.name)}, owner: ${JSON.stringify(
        c.owner,
    )}, family: ${JSON.stringify(c.family)}, returnKind: ${JSON.stringify(c.returnKind)},${runtimeType} params: [${params}] }`;
}

function buildDocSections(queries, family) {
    const inFamily = queries.filter((q) => q.family === family);
    const owners = [...new Set(inFamily.map((q) => q.owner))];
    return owners.map((owner) => {
        const lines = inFamily.filter((q) => q.owner === owner).map((q) => `  ${queryDocLine(q)}`);
        const article = /^[aeiou]/i.test(owner) ? "an" : "a";
        const scope =
            family === "shape"
                ? `target must be ${article} ${owner}`
                : `target must be ${article} ${owner} (or a subtype of it)`;
        return `${owner}.* (${scope}):\n${lines.join("\n")}`;
    });
}

/** The protocol every query family shares: target, refs, result encodings, kind encodings. */
const QUERY_PROTOCOL = `- target: an op id, an existing node id, a sub-shape ref (q1#2), or a curve/surface ref.
- Refs persist across run_program calls on the same document and re-resolve against the live shape; a ref whose source node was deleted fails with a clear error — re-run the query that produced it. At most 256 refs are kept per document: in a long session the oldest are evicted and later fail as "Unknown ref".
- Every query op needs an "id"; its return value comes back in the response "results" under that id. Result encodings: data queries return the plain value; curve/surface-producing queries (edge.curve, face.surface, trimmedCurve.basisCurve, ...) return { ref, kind } where kind is "curve" or "surface" — pass ref as the target of follow-up queries, and only to members matching its kind; single-shape queries (wire.toFace, wire.offset, face.outerWire, edge.trim, ...) return { ref, kind: "shape" } — the ref works both as a query target and as a shape argument in creation ops; list queries (shape.findSubShapes, wire.edgeLoop) return { count, refs, kind: "shape" }; mutation queries (curve.reverse, trimmedCurve.setTrim, ...) return null and modify the target ref's geometry in place — the mutation is remembered and re-applied whenever the ref is re-resolved.
- Query ops never consume or delete the referenced node, and never create scene nodes.
- kind encodings: xyz={x,y,z}; plane/refOrPlane={origin:{x,y,z}, normal:{x,y,z}?, xvec:{x,y,z}?} (XY-oriented through origin when normal is omitted) or, for refOrPlane, a shape ref string; line/refOrLine={point:{x,y,z},direction:{x,y,z}} or a ref string; matrix={array:[16 numbers, column-major]}; shapeType one of solid|shell|face|wire|edge|vertex|compound|compoundSolid (the plural is accepted too, and shape.findSubShapes' subshapeType may be left out — it then means edge); ref/curveRef/surfaceRef take a ref string.`;

/** What belongs to one family and would only be noise in the other two documents. */
const QUERY_NOTES = {
    shape: `- Shape/vertex/edge/wire/face ops are the topology half: measure a solid, find its faces and edges, walk a wire, close a wire into a face. The curve behind an edge and the surface behind a face are the curve-query and surface-query skills.
- Type hierarchy of the refs these ops return: circle/ellipse/hyperbola/parabola are conic; conic/line/bezierCurve/bsplineCurve/trimmedCurve/offsetCurve are curve — curve.* and conic.* members apply to those targets too. Surfaces likewise: cylindricalSurface/planeSurface/sphericalSurface/... are elementarySurface, and every *Surface is a surface.
- shape.containsPoint(target, point, containsBoundary?, tolerance?) asks whether the point lies in the shape — the two trailing arguments default to true (a point ON the boundary counts) and 0.001 mm — and reads it by the shape's own kind: a solid's volume — or, for the compound a body, a boolean result and an import all are (shape.shapeType reports it, and so does get_document_state's shapeKind), any of the solids it holds — a face's region, an edge's curve within its parameter window, a wire's edges, a shell's faces, a vertex's own point. containsBoundary says whether a point ON the boundary counts (a solid's surface, a face's own edges); a kind with no interior (edge, wire, shell, vertex) answers only the boundary reading, so by default it answers true for a point on it — pass false to require a point strictly inside. The individual solids a compound is built from are shape.findSubShapes(target, solid) — those refs (q1#0) are what the solid, face and edge families take.
- A face's SURFACE (face.surface → plane/cylinder/...) is NOT its boundary curve: to inspect the edges bounding a face (e.g. the circular rim of a cylinder's top face), run shape.findSubShapes with subshapeType=edge on the face or solid, then edge.curve on the edge refs.`,
    curve: `- These ops read and edit the curve behind edges. Obtain a curve ref with edge.curve (shape-query) or pass an edge ref directly — see Auto-derivation below.
- Type hierarchy: circle/ellipse/hyperbola/parabola are conic; conic/line/bezierCurve/bsplineCurve/trimmedCurve/offsetCurve are curve — curve.* and conic.* members apply to those targets too. Use curve.curveType to check what a curve ref actually is.
- edge.curve ALWAYS yields a trimmedCurve (it carries the edge's parameter range), even for a straight or circular edge.
- Auto-derivation: curve-family queries accept an edge shape ref directly (edge.curve is applied for you). Type-specific curve members (circle.radius, line.direction, ...) additionally unwrap a trimmedCurve to its basisCurve, so circle.radius works straight on an edge ref. curve.curveType is the exception — it reports the target's own type, so on an edge or trimmedCurve it says "trimmedCurve"; chain trimmedCurve.basisCurve (callable on an edge ref too) to classify the underlying curve. Mutation queries (curve.reverse, trimmedCurve.setTrim) are strict: they need an explicit curve ref from edge.curve.
- A trimmed curve reports its own parameter window, so length/tangent/parameter apply to the trimmed span; chain trimmedCurve.basisCurve when the underlying full curve is what you need.`,
    surface: `- These ops read the surface behind faces. Obtain a surface ref with face.surface (shape-query), or pass a face ref directly — see Auto-derivation below.
- Type hierarchy: cylindricalSurface/planeSurface/sphericalSurface/... are elementarySurface, and every *Surface is a surface; members of the concrete type apply when the target is one. surface.isPlanar answers the common question of whether a face's surface is flat.
- Auto-derivation: surface-family queries accept a face shape ref directly (face.surface is applied for you).
- A face's SURFACE is NOT its boundary curve: to inspect the edges bounding a face (e.g. the circular rim of a cylinder's top face), run shape.findSubShapes with subshapeType=edge on the face or solid, then edge.curve on the edge refs.`,
};

const QUERY_EXAMPLES = {
    shape: `Examples:
- Measure a solid: { "method": "shape.volume", "target": "<nodeId>", "id": "v" } -> results.v = 12000
- Face area of a box face: { "method": "shape.findSubShapes", "target": "b", "id": "f", "args": { "subshapeType": "face" } } then { "method": "face.area", "target": "f#0", "id": "a" }
- Face from a wire loop: { "method": "wire.toFace", "target": "<wireRef>", "id": "f" } -> results.f = { ref: "f", kind: "shape" }, then e.g. { "method": "face.area", "target": "f", "id": "a" }
- Edges of a solid: { "method": "shape.findSubShapes", "target": "<solidId>", "id": "e", "args": { "subshapeType": "edge" } } -> results.e = { count, refs, kind: "shape" }; pass e#0, e#1, ... to edge/curve queries.`,
    curve: `Examples:
- Classify a solid's edge: { "method": "shape.findSubShapes", "target": "<solidId>", "id": "e", "args": { "subshapeType": "edge" } }, then { "method": "trimmedCurve.basisCurve", "target": "e#0", "id": "c" }, then { "method": "curve.curveType", "target": "c", "id": "t" } — and when t is "circle", { "method": "circle.radius", "target": "e#0", "id": "r" } works directly on the edge ref.
- Length of an edge: { "method": "curve.length", "target": "e#0", "id": "l" }.
- Endpoints and tangent: { "method": "edge.ends", "target": "e#0", "id": "p" } (shape-query) and { "method": "curve.value", "target": "e#0", "id": "v", "args": { "parameter": 0.5 } }.`,
    surface: `Examples:
- Surface bounds: { "method": "face.surface", "target": "f#0", "id": "s" } then { "method": "surface.bounds", "target": "s", "id": "uv" }
- Normal at a parameter: { "method": "surface.dn", "target": "s", "id": "n", "args": { "u": 0.5, "v": 0.5, "nu": 1, "nv": 0 } }
- Is a face flat: { "method": "surface.isPlanar", "target": "f#0", "id": "flat" }.
- Project a point onto a face's surface: { "method": "surface.nearestPoint", "target": "s", "id": "p", "args": { "point": { "x": 10, "y": 20, "z": 5 } } }.`,
};

/** Escape a document for embedding inside a generated template literal. */
function inlineDoc(text) {
    return text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

function buildQueryDoc(queries, family) {
    const title = {
        shape: "Shape query API",
        curve: "Curve query API",
        surface: "Surface query API",
    }[family];
    // Only the surface document can reach semiAngle, so only it carries the exception.
    const units =
        family === "surface"
            ? "units: mm, angles: degrees — the exception is conicalSurface.semiAngle, which reports OCCT's native radians"
            : "units: mm, angles: degrees";
    return `${title} (${units}). Run via run_program query ops:
{ "method": "<owner>.<name>", "target": "<ref>", "id": "q1", "args": { ... } }
${QUERY_PROTOCOL}
${QUERY_NOTES[family]}

${buildDocSections(queries, family).join("\n\n")}

${QUERY_EXAMPLES[family]}`;
}

function renderGenerated(capabilities, queries) {
    const header = [
        "// Part of the Chili3d Project, under the AGPL-3.0 License.",
        "// See LICENSE file in the project root for full license information.",
        "",
        "// AUTO-GENERATED by scripts/generate-shape-capabilities.mjs — do not edit by hand.",
        "// Source of truth: packages/core/src/shape/{shapeFactory,shape,curve,surface}.ts.",
        "",
    ].join("\n");

    const sourceLines = capabilities.map((c) => `  ${c.method}(${paramList(c.params)}) -> ${c.returnKind}`);
    const queryDocs = {
        shape: buildQueryDoc(queries, "shape"),
        curve: buildQueryDoc(queries, "curve"),
        surface: buildQueryDoc(queries, "surface"),
    };
    const queryEntries = queries.map(renderQueryEntry).join(",\n");
    const ownerUnion = [...new Set(queries.map((q) => q.owner))].map((o) => JSON.stringify(o)).join(" | ");

    return header + renderBody(capabilities, queryEntries, ownerUnion, sourceLines, queryDocs);
}

function renderBody(capabilities, queryEntries, ownerUnion, sourceLines, queryDocs) {
    return `
export type ShapeParamKind =
    | "number" | "boolean" | "string" | "numberArray"
    | "xyz" | "xyzArray" | "plane" | "line"
    | "ref" | "refArray" | "curveRef" | "surfaceRef" | "refOrLine" | "refOrPlane" | "shapeType" | "enum";

export type ShapeReturnKind =
    | "solid" | "edge" | "wire" | "face" | "compound" | "shell" | "vertex" | "shape" | "shapeWithData";

export interface ShapeCapabilityParam {
    name: string;
    kind: ShapeParamKind;
    enum?: string[];
    required?: boolean;
}

export interface ShapeCapability {
    method: string;
    returnKind: ShapeReturnKind;
    params: ShapeCapabilityParam[];
}

export type QueryOwner = ${ownerUnion};

export type QueryFamily = "shape" | "curve" | "surface";

export type QueryReturnKind =
    | "data"
    | "shapeType"
    | "curveRef"
    | "surfaceRef"
    | "shapeRef"
    | "refList"
    | "mutate";

export interface QueryCapability {
    method: string;
    name: string;
    owner: QueryOwner;
    family: QueryFamily;
    returnKind: QueryReturnKind;
    /** Concrete curve owners are validated at runtime against the target's curveType. */
    runtimeType?: string;
    params: ShapeCapabilityParam[];
}

export const shapeCapabilities: ShapeCapability[] = [
${capabilities.map((c) => `    { method: ${JSON.stringify(c.method)}, returnKind: ${JSON.stringify(c.returnKind)}, params: [\n        ${c.params.map(kindLine).join(",\n        ")}\n    ] }`).join(",\n")}
];

export const queryCapabilities: QueryCapability[] = [
${queryEntries}
];

export const capabilitiesSource = \`Available modeling capabilities (from IShapeFactory; units: mm, angles: degrees — the exception is simplifyShape's angleTolerance, which OCCT takes in radians):
${sourceLines.join("\n")}
JSON encoding: XYZ={x,y,z}; Plane={origin:{x,y,z}, normal:{x,y,z}?, xvec:{x,y,z}?} — an XY-oriented plane through origin when normal is omitted; Line={point:{x,y,z},direction:{x,y,z}} — a point plus a direction, NOT {start,end} ("line(start,end)" above is a creation method that builds an edge; to revolve around an existing edge, query edge.ends and derive point/direction from them); a shape/ref parameter takes an op id from any run_program call on this document or an existing node id; number[] is a plain number array — for fillet/chamfer "edges" it takes edge indices in the order returned by shape.findSubShapes(target, edge), so run that query first and pick indices from the edges' geometry (e.g. via edge.ends); enum params list their allowed values inline (a|b|c). Geometric params (plane/center/normal) may be omitted and default to the origin/Z axis. Params marked with ? are optional and may be omitted; the factory default applies. A method returning "shapeWithData" (removeFillet) creates its node from the result's shape; array extras (newEdges) come back in "results" under "<opId>.<key>" as { count, refs, kind: "shape" } with refs named <opId>#<key>#0..n.
Placement: box/rect/pyramid — plane.origin is a CORNER, the shape extends +dx/+dy/+dz from it. cylinder/cone — center is the BASE-FACE center, the shape extends +dz along normal. sphere — center is the true center. To center a box at P use origin = P - (dx/2,dy/2,dz/2); to center a cylinder/cone at P use center = P - normal*(dz/2).
polygon: pass the corner points in PERIMETER ORDER, at least 3, ALL ON ONE PLANE, and REPEAT THE FIRST POINT as the last point to close the wire explicitly. polygon returns a WIRE, not a face — prism/revolve take it as it is: a CLOSED wire (or a closed edge such as a circle) is closed into a face for you and sweeps a solid, while an UNCLOSED one is swept into an open SHELL, a silent wrong result that breaks downstream booleans and fillets. A self-crossing point order (bowtie) yields a degenerate near-zero-area face, not an error — order points around the perimeter.\`;

export const queryApiDoc = \`${inlineDoc(queryDocs.shape)}\`;

export const curveQueryApiDoc = \`${inlineDoc(queryDocs.curve)}\`;

export const surfaceQueryApiDoc = \`${inlineDoc(queryDocs.surface)}\`;
`;
}

main();
