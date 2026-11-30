import ts from "typescript";

const MESSAGES = {
  "review-raw-render-pipeline":
    "Review whether use.gpu render machinery fits this pipeline call; the receiver type is not verified.",
  "review-manual-webgpu-controls":
    "WebGPU context and manual pointer/wheel listeners share this file; review upstream controls before maintaining a parallel path.",
  "review-shader-composition":
    "Accessor-only WGSL composition may fit use.gpu shader composition; review the binding and layout contract.",
  "review-keyed-render-host":
    "A dynamic render-host key may reset GPU resources; review whether scoped invalidation suffices.",
};

/**
 * Syntactic review prompts, not a raw-WebGPU ban or proof that an upstream
 * primitive is semantically equivalent or safe to substitute. Names are not
 * resolved to imports or GPUDevice types; control listeners are file-local.
 */
export function inspectReuse(path, code) {
  const source = ts.createSourceFile(
    path,
    code,
    ts.ScriptTarget.Latest,
    true,
  );
  const findings = [];
  const canvases = [];
  const events = new Set();
  const lineOf = (node) =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const add = (rule, node) =>
    findings.push({ path, line: lineOf(node), rule, message: MESSAGES[rule] });
  const visit = (node) => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ["LiveCanvas", "AutoCanvas", "WebGPU"].includes(
        node.tagName.getText(source).split(".").at(-1),
      )
    ) {
      const key = node.attributes.properties.find((attribute) =>
        ts.isJsxAttribute(attribute) && attribute.name.getText(source) === "key"
      );
      if (
        key?.initializer && ts.isJsxExpression(key.initializer) &&
        key.initializer.expression &&
        !ts.isLiteralExpression(key.initializer.expression)
      ) add("review-keyed-render-host", key);
    }
    if (
      ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) &&
      node.tag.text === "wgsl" &&
      ts.isNoSubstitutionTemplateLiteral(node.template)
    ) {
      // Deliberately narrow: two explicit links and a single nested accessor
      // return. Arithmetic, interpolations and general WGSL are not classified.
      const compact = node.template.text.replace(/\/\/[^\n]*/g, "").replace(
        /\s+/g,
        "",
      );
      const match = compact.match(
        /^@linkfn(\w+)\(\w+:u32\)->u32;@linkfn(\w+)\(\w+:u32\)->([^;]+);@exportfn\w+\((\w+):u32\)->([^{}]+)\{return(\w+)\((\w+)\((\w+)\)\);\}$/,
      );
      if (
        match && match[1] === match[7] && match[2] === match[6] &&
        match[3] === match[5] && match[4] === match[8]
      ) add("review-shader-composition", node);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
        ? callee.text
        : "";
      if (
        name === "createRenderPipeline" || name === "createRenderPipelineAsync"
      ) add("review-raw-render-pipeline", node);
      if (node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        const argument = node.arguments[0].text;
        if (name === "getContext" && argument === "webgpu") canvases.push(node);
        if (name === "addEventListener" || name === "on") events.add(argument);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (
    canvases.length && events.has("wheel") && events.has("pointermove") &&
    events.has("pointerdown")
  ) add("review-manual-webgpu-controls", canvases[0]);
  return findings.sort((a, b) =>
    a.line - b.line || a.rule.localeCompare(b.rule)
  );
}
