/**
 * What each grammar calls a type, a function, a typed name and a call.
 * Hooks receive one syntax node and return plain data; see adapter.mjs.
 *
 *   type(node)     { name, kind, bases, body, exported }
 *   func(node)     { name, kind, params, returns, body, exported, ownerType, receiver }
 *   vars(node)     [{ name, type, value | expr, field, symbol }]
 *   call(node)     { fn | construct | implied, name, receiver, args, spread }
 *   expr(node)     ['n', name] ['a', object, member] ['c', callee] ['i', collection] ['new', type] ['this'] ['super']
 *   imports(node)  [{ path, alias, wildcard }]
 */
import { typeOf } from './adapter.mjs';

const field = (node, name) => node.childForFieldName(name);
const kids = node => (node ? node.namedChildren.filter(Boolean) : []);
const find = (node, ...types) => kids(node).find(child => types.includes(child.type)) ?? null;
const every = (node, ...types) => kids(node).filter(child => types.includes(child.type));
const argsOf = node => { const list = kids(node).filter(child => !/comment/.test(child.type)); return { args: list.length, spread: list.some(child => /spread|splat|variadic/.test(child.type) || /^\.\.\.|\.\.\.$|^\*/.test(child.text.slice(0, 3) + child.text.slice(-3))) }; };
const named = (node, name = 'name') => field(node, name)?.text ?? null;
const decoratorsOf = (node, ...types) => {
  const out = [];
  const visit = current => { for (const child of kids(current)) if (types.includes(child.type)) { const text = child.text.replace(/^[@[#\s]+|\]$/g, ''); const match = /^([\w.\\:]+)\s*(\(.*\))?/s.exec(text); if (match) out.push({ name: match[1], args: match[2]?.slice(0, 160) ?? null }); } else if (/^(?:modifiers|attribute_list|attribute_group)$/.test(child.type)) visit(child); };
  visit(node);
  return out.length ? { decorators: out } : {};
};
/** An element of the collection an expression denotes. */
const item = expression => expression && ['i', expression];
const words = node => kids(node).filter(child => /modifier|modifiers/.test(child.type)).map(child => child.text).join(' ');

const go = {
  scope: 'directory', structural: true, bareMembers: false,
  pkg: node => node.type === 'package_clause' ? kids(node)[0]?.text : null,
  type(node) {
    if (node.type !== 'type_spec' && node.type !== 'type_alias') return null;
    const name = named(node); const body = field(node, 'type');
    const kind = body?.type === 'struct_type' ? 'struct' : body?.type === 'interface_type' ? 'interface' : 'type';
    const bases = kind === 'struct' ? every(find(body, 'field_declaration_list'), 'field_declaration').filter(item => !field(item, 'name')).map(item => ({ name: field(item, 'type')?.text ?? '' }))
      : kind === 'interface' ? kids(body).filter(item => /^(?:type_elem|constraint_elem|type_identifier|qualified_type)$/.test(item.type)).map(item => ({ name: item.text })) : [];
    const element = kind === 'type' ? typeOf(body?.text) : null;
    return name && { name, kind, bases, body, exported: /^\p{Lu}/u.test(name), ...(element?.startsWith('[]') ? { element: element.slice(2) } : {}) };
  },
  func(node) {
    if (!['function_declaration', 'method_declaration', 'method_spec', 'method_elem'].includes(node.type)) return null;
    const name = named(node); if (!name) return null;
    const params = every(field(node, 'parameters'), 'parameter_declaration', 'variadic_parameter_declaration').flatMap(item => { const names = every(item, 'identifier'); const type = field(item, 'type')?.text; return (names.length ? names : [null]).map(child => ({ name: child?.text ?? '_', type, optional: item.type === 'variadic_parameter_declaration' })); });
    const result = field(node, 'result');
    const returns = result?.type === 'parameter_list' ? field(kids(result)[0] ?? result, 'type')?.text : result?.text;
    const common = { name, params, returns, variadic: /\.\.\./.test(field(node, 'parameters')?.text ?? ''), exported: /^\p{Lu}/u.test(name) };
    if (node.type === 'function_declaration') return { ...common, kind: 'function', body: field(node, 'body') };
    if (node.type !== 'method_declaration') return { ...common, kind: 'method-signature' };
    const receiver = kids(field(node, 'receiver'))[0]; const type = typeOf(field(receiver, 'type')?.text);
    return { ...common, kind: 'method', body: field(node, 'body'), ownerName: type, ownerType: type, receiver: { name: named(receiver), type } };
  },
  vars(node) {
    if (node.type === 'field_declaration') return every(node, 'field_identifier').map(item => ({ name: item.text, type: field(node, 'type')?.text, symbol: true, exported: /^\p{Lu}/u.test(item.text) }))
      .concat(field(node, 'name') ? [] : [{ name: typeOf(field(node, 'type')?.text)?.split('.').at(-1), type: field(node, 'type')?.text }]);
    if (node.type === 'short_var_declaration') { const left = kids(field(node, 'left')); const right = kids(field(node, 'right')); return left.map((item, index) => ({ name: item.text, value: right.length === left.length ? right[index] : index === 0 ? right[0] : null })).filter(item => item.value); }
    if (node.type === 'range_clause') { const names = kids(field(node, 'left')); return names[1] ? [{ name: names[1].text, expr: item(go.expr(field(node, 'right'))) }] : []; }
    if (node.type === 'var_spec' || node.type === 'const_spec') return every(node, 'identifier').map((item, index) => ({ name: item.text, type: field(node, 'type')?.text, value: kids(field(node, 'value'))[index], symbol: true, exported: /^\p{Lu}/u.test(item.text) }));
    return [];
  },
  imports: node => node.type === 'import_spec' ? [{ path: named(node, 'path').slice(1, -1), alias: named(node) ?? undefined }] : [],
  call(node) {
    if (node.type !== 'call_expression') return null;
    const fn = field(node, 'function');
    return { fn, receiver: field(fn, 'operand'), ...argsOf(field(node, 'arguments')) };
  },
  expr(node) {
    switch (node?.type) {
      case 'identifier': return ['n', node.text];
      case 'selector_expression': { const object = go.expr(field(node, 'operand')); return object && ['a', object, named(node, 'field')]; }
      case 'call_expression': { const fn = field(node, 'function'); if (fn.text === 'new') return ['t', typeOf(kids(field(node, 'arguments'))[0]?.text)]; const callee = go.expr(fn); return callee && ['c', callee]; }
      case 'index_expression': return item(go.expr(field(node, 'operand')));
      case 'composite_literal': return ['t', typeOf(field(node, 'type')?.text)];
      case 'unary_expression': return go.expr(field(node, 'operand'));
      case 'parenthesized_expression': return go.expr(kids(node)[0]);
      case 'type_assertion_expression': return ['t', typeOf(field(node, 'type')?.text)];
      default: return null;
    }
  }
};

const javaTypes = { class_declaration: 'class', interface_declaration: 'interface', enum_declaration: 'enum', record_declaration: 'class', annotation_type_declaration: 'interface' };
const java = {
  scope: 'package',
  pkg: node => node.type === 'package_declaration' ? kids(node).at(-1)?.text : null,
  type(node) {
    const kind = javaTypes[node.type]; if (!kind) return null;
    const bases = [...kids(field(node, 'superclass')).map(item => ({ name: item.text, kind: 'extends' })), ...[field(node, 'interfaces'), find(node, 'extends_interfaces')].flatMap(list => kids(find(list ?? node, 'type_list'))).map(item => ({ name: item.text, kind: kind === 'interface' ? 'extends' : 'implements' }))];
    return { name: named(node), kind, bases, body: field(node, 'body'), exported: /\bpublic\b/.test(words(node)), ...decoratorsOf(node, 'annotation', 'marker_annotation') };
  },
  func(node, owner) {
    if (!['method_declaration', 'constructor_declaration', 'compact_constructor_declaration'].includes(node.type)) return null;
    const list = every(field(node, 'parameters'), 'formal_parameter', 'spread_parameter');
    const body = field(node, 'body');
    return { name: named(node), kind: node.type !== 'method_declaration' ? 'constructor' : body || owner.kind !== 'interface' ? 'method' : 'method-signature', body, returns: field(node, 'type')?.text, params: list.map(item => ({ name: named(item) ?? find(item, 'variable_declarator')?.text, type: field(item, 'type')?.text })), variadic: list.some(item => item.type === 'spread_parameter'), exported: owner.kind === 'interface' || !/\bprivate\b/.test(words(node)), static: /\bstatic\b/.test(words(node)), ...decoratorsOf(node, 'annotation', 'marker_annotation') };
  },
  vars(node) {
    if (node.type === 'field_declaration' || node.type === 'local_variable_declaration') { const type = field(node, 'type')?.text; return every(node, 'variable_declarator').map(item => ({ name: named(item), type: type === 'var' ? null : type, value: type === 'var' ? field(item, 'value') : null, symbol: node.type === 'field_declaration', exported: !/\bprivate\b/.test(words(node)) })); }
    if (node.type === 'enhanced_for_statement' || node.type === 'resource' || node.type === 'instanceof_expression') return named(node) ? [{ name: named(node), type: field(node, node.type === 'instanceof_expression' ? 'right' : 'type')?.text }] : [];
    if (node.type === 'record_declaration') return every(field(node, 'parameters'), 'formal_parameter').map(item => ({ name: named(item), type: field(item, 'type')?.text }));
    return [];
  },
  imports: node => node.type === 'import_declaration' ? [{ path: kids(node)[0].text, wildcard: Boolean(find(node, 'asterisk')) }] : [],
  call(node) {
    if (node.type === 'object_creation_expression') return { construct: field(node, 'type').text, ...argsOf(field(node, 'arguments')) };
    if (node.type === 'method_invocation') return { fn: node, name: `${field(node, 'object') ? `${field(node, 'object').text}.` : ''}${named(node)}`, receiver: field(node, 'object'), ...argsOf(field(node, 'arguments')) };
    return null;
  },
  expr(node, asCallee = false) {
    switch (node?.type) {
      case 'identifier': case 'type_identifier': return ['n', node.text];
      case 'this': return ['this'];
      case 'super': return ['super'];
      case 'field_access': { const object = java.expr(field(node, 'object')); return object && ['a', object, named(node, 'field')]; }
      case 'method_invocation': { const object = field(node, 'object'); const inner = object ? java.expr(object) : null; const callee = object ? inner && ['a', inner, named(node)] : ['n', named(node)]; return callee && (asCallee ? callee : ['c', callee]); }
      case 'object_creation_expression': return ['t', typeOf(field(node, 'type').text)];
      case 'array_access': return item(java.expr(field(node, 'array')));
      case 'cast_expression': return ['t', typeOf(field(node, 'type').text)];
      case 'parenthesized_expression': return java.expr(kids(node)[0]);
      default: return null;
    }
  }
};

const ktType = node => find(node, 'user_type', 'nullable_type')?.text ?? null;
const kotlin = {
  scope: 'package', openTypes: true,
  pkg: node => node.type === 'package_header' ? find(node, 'identifier')?.text : null,
  type(node) {
    if (node.type !== 'class_declaration' && node.type !== 'object_declaration' && node.type !== 'companion_object') return null;
    const name = find(node, 'type_identifier')?.text ?? 'Companion';
    const head = node.text.slice(0, 400);
    const bases = every(node, 'delegation_specifier').map(item => ({ name: find(item, 'constructor_invocation') ? ktType(find(item, 'constructor_invocation')) : ktType(item) ?? ktType(find(item, 'explicit_delegation') ?? item) ?? '' }));
    return { name, kind: /^[^({]*\binterface\b/.test(head) ? 'interface' : /^[^({]*\benum\s+class\b/.test(head) ? 'enum' : 'class', bases, body: find(node, 'class_body', 'enum_class_body'), exported: !/\bprivate\b/.test(words(node)), ...decoratorsOf(node, 'annotation') };
  },
  func(node, owner) {
    if (node.type !== 'function_declaration' && node.type !== 'secondary_constructor') return null;
    const children = kids(node); const at = children.findIndex(child => child.type === 'simple_identifier');
    const list = find(node, 'function_value_parameters');
    const params = kids(list).flatMap((child, index, all) => child.type === 'parameter' ? [{ name: find(child, 'simple_identifier')?.text, type: ktType(child), optional: Boolean(all[index + 1]) && !/^parameter/.test(all[index + 1].type) }] : []);
    const listAt = children.indexOf(list);
    const extended = children.slice(0, Math.max(at, 0)).find(child => /_type$/.test(child.type));
    const inType = ['class', 'interface', 'enum'].includes(owner.kind); const body = find(node, 'function_body');
    return { name: node.type === 'secondary_constructor' ? 'constructor' : children[at]?.text ?? 'anonymous', kind: node.type === 'secondary_constructor' ? 'constructor' : !inType ? 'function' : body || owner.kind !== 'interface' ? 'method' : 'method-signature', body, params, variadic: /\bvararg\b/.test(list?.text ?? ''), returns: children.slice(listAt + 1).find(child => /_type$/.test(child.type))?.text, ...(extended ? { extends: extended.text } : {}), exported: !/\bprivate\b/.test(words(node)), ...decoratorsOf(node, 'annotation') };
  },
  vars(node) {
    if (node.type === 'property_declaration') { const item = find(node, 'variable_declaration'); if (!item) return []; const value = kids(node).find((child, index, all) => index > all.indexOf(item) && !/getter|setter|delegate/.test(child.type)); return [{ name: find(item, 'simple_identifier')?.text, type: ktType(item), value: ktType(item) ? null : value, symbol: true, exported: !/\bprivate\b/.test(words(node)) }]; }
    if (node.type === 'for_statement') return [{ name: find(find(node, 'variable_declaration'), 'simple_identifier')?.text, expr: item(kotlin.expr(kids(node)[1])) }];
    if (node.type === 'class_parameter') return [{ name: find(node, 'simple_identifier')?.text, type: ktType(node), field: true }];
    return [];
  },
  imports: node => node.type === 'import_header' ? [{ path: find(node, 'identifier').text, alias: find(find(node, 'import_alias') ?? node, 'type_identifier', 'simple_identifier')?.text, wildcard: Boolean(find(node, 'wildcard_import')) }] : [],
  call(node) {
    if (node.type !== 'call_expression') return null;
    const [fn, suffix] = kids(node); const list = find(suffix, 'value_arguments'); const { args, spread } = argsOf(list);
    return { fn, receiver: fn.type === 'navigation_expression' ? kids(fn)[0] : null, args: args + (find(suffix, 'annotated_lambda', 'lambda_literal') ? 1 : 0), spread };
  },
  expr(node) {
    switch (node?.type) {
      case 'simple_identifier': return ['n', node.text];
      case 'this_expression': return ['this'];
      case 'super_expression': return ['super'];
      case 'navigation_expression': { const [target, suffix] = kids(node); const object = kotlin.expr(target); const name = find(suffix, 'simple_identifier')?.text; return object && name ? ['a', object, name] : null; }
      case 'call_expression': { const callee = kotlin.expr(kids(node)[0]); return callee && ['c', callee]; }
      case 'as_expression': return ['t', typeOf(kids(node)[1]?.text)];
      case 'parenthesized_expression': return kotlin.expr(kids(node)[0]);
      case 'postfix_expression': return kotlin.expr(kids(node)[0]);
      default: return null;
    }
  }
};

const csTypes = { class_declaration: 'class', interface_declaration: 'interface', struct_declaration: 'struct', enum_declaration: 'enum', record_declaration: 'class', record_struct_declaration: 'struct' };
const csExported = node => /\b(?:public|internal|protected)\b/.test(words(node));
const csharp = {
  scope: 'namespace', openTypes: true,
  pkg: node => ['namespace_declaration', 'file_scoped_namespace_declaration'].includes(node.type) ? named(node) : null,
  type(node) {
    const kind = csTypes[node.type]; if (!kind) return null;
    return { name: named(node), kind, bases: kids(field(node, 'bases') ?? find(node, 'base_list')).filter(item => item.type !== 'argument_list').map(item => ({ name: item.type === 'primary_constructor_base_type' ? kids(item)[0].text : item.text })), body: field(node, 'body'), exported: csExported(node), ...decoratorsOf(node, 'attribute') };
  },
  func(node, owner) {
    if (!['method_declaration', 'constructor_declaration', 'local_function_statement'].includes(node.type)) return null;
    const list = every(field(node, 'parameters'), 'parameter'); const body = field(node, 'body') ?? find(node, 'block', 'arrow_expression_clause');
    return { name: named(node), kind: node.type === 'constructor_declaration' ? 'constructor' : node.type === 'local_function_statement' ? 'function' : body || owner.kind !== 'interface' ? 'method' : 'method-signature', body, returns: (field(node, 'returns') ?? field(node, 'type'))?.text, params: list.filter(item => !/^\s*this\b/.test(item.text)).map(item => ({ name: named(item), type: field(item, 'type')?.text, optional: /=/.test(item.text) })), variadic: /\bparams\b/.test(field(node, 'parameters')?.text ?? ''), ...(/^\s*this\b/.test(list[0]?.text ?? '') ? { extends: field(list[0], 'type')?.text.replace(/^this\s+/, '') } : {}), exported: owner.kind === 'interface' || csExported(node), async: /\basync\b/.test(words(node)), static: /\bstatic\b/.test(words(node)), ...decoratorsOf(node, 'attribute') };
  },
  vars(node) {
    if (node.type === 'variable_declaration') { const type = field(node, 'type')?.text; const inField = node.parent?.type === 'field_declaration'; return every(node, 'variable_declarator').map(item => { const value = kids(find(item, 'equals_value_clause') ?? null)[0] ?? kids(item)[1]; return { name: named(item) ?? kids(item)[0]?.text, type: type === 'var' ? null : type, value: type === 'var' ? value : null, symbol: inField, exported: inField && csExported(node.parent) }; }); }
    if (node.type === 'property_declaration') return [{ name: named(node), type: field(node, 'type')?.text, symbol: true, exported: csExported(node) }];
    if (node.type === 'foreach_statement') { const type = field(node, 'type')?.text; return [{ name: named(node, 'left'), ...(type && type !== 'var' ? { type } : { expr: item(csharp.expr(field(node, 'right'))) }) }]; }
    if (['class_declaration', 'record_declaration', 'struct_declaration'].includes(node.type)) return every(find(node, 'parameter_list'), 'parameter').map(item => ({ name: named(item), type: field(item, 'type')?.text }));
    if (node.type === 'declaration_pattern' || node.type === 'declaration_expression') return [{ name: named(node) ?? find(node, 'identifier')?.text, type: field(node, 'type')?.text }];
    return [];
  },
  imports: node => node.type === 'using_directive' && kids(node).length ? [{ path: kids(node).at(-1).text, wildcard: !/=/.test(node.text), alias: /=/.test(node.text) ? kids(node)[0].text.replace(/\s*=.*/, '') : undefined }] : [],
  call(node) {
    if (node.type === 'object_creation_expression') return { construct: field(node, 'type').text, ...argsOf(field(node, 'arguments')) };
    if (node.type !== 'invocation_expression') return null;
    const fn = field(node, 'function');
    return { fn: fn.type === 'conditional_access_expression' ? fn : fn, receiver: field(fn, 'expression'), ...argsOf(field(node, 'arguments')) };
  },
  expr(node) {
    switch (node?.type) {
      case 'identifier': return ['n', node.text];
      case 'generic_name': return ['n', kids(node)[0].text];
      case 'this_expression': case 'this': return ['this'];
      case 'base_expression': case 'base': return ['super'];
      case 'member_access_expression': { const object = csharp.expr(field(node, 'expression')); const name = field(node, 'name'); return object && name ? ['a', object, name.type === 'generic_name' ? kids(name)[0].text : name.text] : null; }
      case 'conditional_access_expression': { const [target, binding] = kids(node); const object = csharp.expr(field(node, 'condition') ?? target); const name = /^\.?(\w+)/.exec(binding?.text ?? '')?.[1]; return object && name ? ['a', object, name] : null; }
      case 'invocation_expression': { const callee = csharp.expr(field(node, 'function')); return callee && ['c', callee]; }
      case 'object_creation_expression': return ['t', typeOf(field(node, 'type').text)];
      case 'cast_expression': return ['t', typeOf(field(node, 'type')?.text)];
      case 'as_expression': return ['t', typeOf(field(node, 'right')?.text)];
      case 'element_access_expression': return item(csharp.expr(field(node, 'expression')));
      case 'await_expression': case 'parenthesized_expression': return csharp.expr(kids(node)[0]);
      default: return null;
    }
  }
};

const phpTypes = { class_declaration: 'class', interface_declaration: 'interface', trait_declaration: 'trait', enum_declaration: 'enum' };
const phpVar = node => node?.text.replace(/^&?\$/, '');
const php = {
  scope: 'package', bareMembers: false,
  pkg: node => node.type === 'namespace_definition' ? named(node) : null,
  type(node) {
    const kind = phpTypes[node.type]; if (!kind) return null;
    return { name: named(node), kind, bases: [...kids(find(node, 'base_clause')).map(item => ({ name: item.text })), ...kids(find(node, 'class_interface_clause')).map(item => ({ name: item.text, kind: 'implements' }))], body: field(node, 'body'), ...decoratorsOf(node, 'attribute') };
  },
  mixins: node => node.type === 'use_declaration' ? every(node, 'name', 'qualified_name').map(item => item.text) : [],
  func(node, owner) {
    if (node.type !== 'function_definition' && node.type !== 'method_declaration') return null;
    const list = kids(field(node, 'parameters')).filter(item => /parameter$/.test(item.type)); const name = named(node); const body = field(node, 'body');
    return { name, kind: node.type === 'function_definition' ? 'function' : name === '__construct' ? 'constructor' : body || owner.kind !== 'interface' ? 'method' : 'method-signature', body, returns: field(node, 'return_type')?.text, params: list.map(item => ({ name: phpVar(field(item, 'name')), type: field(item, 'type')?.text, optional: Boolean(field(item, 'default_value')), field: item.type === 'property_promotion_parameter' })), variadic: list.some(item => item.type === 'variadic_parameter'), exported: !/\b(?:private|protected)\b/.test(words(node)), static: Boolean(find(node, 'static_modifier')), ...decoratorsOf(node, 'attribute') };
  },
  vars(node) {
    if (node.type === 'property_declaration') return every(node, 'property_element').map(item => ({ name: phpVar(kids(item)[0]), type: field(node, 'type')?.text, symbol: true, exported: !/\b(?:private|protected)\b/.test(words(node)) }));
    if (node.type === 'assignment_expression') { const left = field(node, 'left'); if (left.type === 'variable_name') return [{ name: phpVar(left), value: field(node, 'right') }]; if (left.type === 'member_access_expression' && field(left, 'object')?.text === '$this') return [{ name: named(left), value: field(node, 'right'), field: true }]; }
    return [];
  },
  imports: node => node.type === 'namespace_use_clause' ? [{ path: kids(node)[0].text.replace(/^\\/, ''), alias: kids(find(node, 'namespace_aliasing_clause') ?? null)[0]?.text }] : [],
  call(node) {
    switch (node.type) {
      case 'object_creation_expression': { const type = find(node, 'name', 'qualified_name'); return type ? { construct: type.text, ...argsOf(find(node, 'arguments')) } : null; }
      case 'function_call_expression': return { fn: field(node, 'function'), ...argsOf(field(node, 'arguments')) };
      case 'member_call_expression': case 'nullsafe_member_call_expression': return { fn: node, name: `${field(node, 'object').text}->${named(node)}`, receiver: field(node, 'object'), ...argsOf(field(node, 'arguments')) };
      case 'scoped_call_expression': return { fn: node, name: `${field(node, 'scope').text}::${named(node)}`, receiver: field(node, 'scope'), ...argsOf(field(node, 'arguments')) };
      default: return null;
    }
  },
  expr(node, asCallee = false) {
    switch (node?.type) {
      case 'name': case 'qualified_name': return ['n', node.text.replace(/^\\/, '').split('\\').at(-1)];
      case 'variable_name': return node.text === '$this' ? ['this'] : asCallee ? null : ['n', phpVar(node)];
      case 'relative_scope': return node.text === 'parent' ? ['super'] : ['self'];
      case 'member_access_expression': case 'nullsafe_member_access_expression': { const object = php.expr(field(node, 'object')); return object && ['a', object, named(node)]; }
      case 'member_call_expression': case 'nullsafe_member_call_expression': { const object = php.expr(field(node, 'object')); const callee = object && ['a', object, named(node)]; return callee && (asCallee ? callee : ['c', callee]); }
      case 'scoped_call_expression': { const object = php.expr(field(node, 'scope')); const callee = object && ['a', object, named(node)]; return callee && (asCallee ? callee : ['c', callee]); }
      case 'function_call_expression': { const callee = php.expr(field(node, 'function'), true); return callee && ['c', callee]; }
      case 'object_creation_expression': return ['t', typeOf(find(node, 'name', 'qualified_name')?.text)];
      case 'parenthesized_expression': return php.expr(kids(node)[0]);
      default: return null;
    }
  }
};

const RUBY_CORE = /^(?:puts|print|p|require|require_relative|raise|attr_reader|attr_writer|attr_accessor|include|extend|prepend|private|protected|public|module_function|lambda|proc|loop|format|freeze|block_given\?)$/;
const ruby = {
  scope: 'global', constructorMember: 'new', staticSelf: true, openTypes: true, include: path => [`${path.replace(/^\.\//, '')}.rb`],
  type(node) {
    if (node.type !== 'class' && node.type !== 'module') return null;
    return { name: named(node)?.replace(/::/g, '.'), kind: node.type === 'class' ? 'class' : 'trait', bases: kids(field(node, 'superclass')).map(item => ({ name: item.text })), body: field(node, 'body') };
  },
  mixins: node => node.type === 'call' && /^(?:include|extend|prepend)$/.test(named(node, 'method') ?? '') && !field(node, 'receiver') ? every(field(node, 'arguments'), 'constant', 'scope_resolution').map(item => item.text) : [],
  func(node, owner) {
    if (node.type !== 'method' && node.type !== 'singleton_method') return null;
    const list = kids(field(node, 'parameters')); const name = named(node);
    return { name, kind: ['class', 'trait'].includes(owner.kind) ? name === 'initialize' ? 'constructor' : 'method' : 'function', body: field(node, 'body'), params: list.filter(item => !/block|splat/.test(item.type)).map(item => ({ name: named(item) ?? item.text, optional: /optional|keyword/.test(item.type) })), variadic: list.some(item => /splat|keyword/.test(item.type)), static: node.type === 'singleton_method' };
  },
  vars(node) {
    if (node.type !== 'assignment') return [];
    const left = field(node, 'left');
    if (left.type === 'identifier') return [{ name: left.text, value: field(node, 'right') }];
    if (left.type === 'instance_variable') { const value = field(node, 'right'); return [{ name: left.text, value, field: true }, { name: left.text.slice(1), value, field: true }]; }
    return left.type === 'constant' ? [{ name: left.text, value: field(node, 'right'), symbol: true }] : [];
  },
  imports: node => node.type === 'call' && /^require(?:_relative)?$/.test(named(node, 'method') ?? '') && kids(field(node, 'arguments'))[0]?.type === 'string' ? [{ path: kids(field(node, 'arguments'))[0].text.slice(1, -1) }] : [],
  call(node) {
    if (node.type === 'call') { const receiver = field(node, 'receiver'); const method = named(node, 'method'); if (!method || (!receiver && RUBY_CORE.test(method))) return null; return { fn: node, name: `${receiver ? `${receiver.text}.` : ''}${method}`, receiver, ...argsOf(field(node, 'arguments')) }; }
    if (node.type === 'identifier' && !/parameters|assignment|^(?:call|method|singleton_method|alias|block_parameter)$/.test(node.parent?.type ?? '')) return { implied: node.text };
    return null;
  },
  expr(node, asCallee = false) {
    switch (node?.type) {
      case 'identifier': case 'constant': case 'instance_variable': return ['n', node.text];
      case 'self': return ['this'];
      case 'scope_resolution': { const scope = ruby.expr(field(node, 'scope')); return scope ? ['a', scope, named(node)] : ['n', named(node)]; }
      case 'call': { const receiver = field(node, 'receiver'); const object = receiver ? ruby.expr(receiver) : null; const callee = receiver ? object && ['a', object, named(node, 'method')] : ['n', named(node, 'method')]; return callee && (asCallee ? callee : ['c', callee]); }
      default: return null;
    }
  }
};

const swift = {
  scope: 'global', openTypes: true,
  type(node) {
    if (node.type !== 'class_declaration' && node.type !== 'protocol_declaration') return null;
    const word = /^(?:[\w@()\s]*?)\b(class|struct|enum|extension|actor|protocol)\b/.exec(node.text.slice(0, 300))?.[1];
    return { name: typeOf(named(node)), kind: word === 'protocol' ? 'interface' : word === 'struct' ? 'struct' : word === 'enum' ? 'enum' : 'class', bases: every(node, 'inheritance_specifier').map(item => ({ name: item.text })), body: field(node, 'body'), exported: !/\b(?:private|fileprivate)\b/.test(words(node)) };
  },
  func(node, owner) {
    if (!['function_declaration', 'protocol_function_declaration', 'init_declaration'].includes(node.type)) return null;
    const children = kids(node); const list = children.filter(item => item.type === 'parameter'); const inType = ['class', 'interface', 'struct', 'enum'].includes(owner.kind);
    const after = children.slice(children.lastIndexOf(list.at(-1)) + 1);
    return { name: node.type === 'init_declaration' ? 'init' : named(node), kind: node.type === 'init_declaration' ? 'constructor' : node.type === 'protocol_function_declaration' ? 'method-signature' : inType ? 'method' : 'function', body: field(node, 'body'), returns: node.type === 'init_declaration' ? null : after.find((item, index) => /_type$/.test(item.type) && (list.length || index))?.text, params: list.map(item => { const at = children.indexOf(item); return { name: every(item, 'simple_identifier').at(-1)?.text, type: kids(item).find(child => /_type$/.test(child.type))?.text, optional: Boolean(children[at + 1]) && !/^(?:parameter|function_body|.*_type|type_constraints|throws|async)$/.test(children[at + 1].type) }; }), variadic: /\.\.\./.test(node.text.slice(0, 400).split('{')[0]), exported: !/\b(?:private|fileprivate)\b/.test(words(node)), static: /\b(?:static|class)\b/.test(words(node)) };
  },
  vars(node) {
    if (node.type === 'for_statement') return [{ name: named(node, 'item'), expr: item(swift.expr(field(node, 'collection'))) }];
    if (node.type !== 'property_declaration') return [];
    const type = find(node, 'type_annotation'); const name = field(node, 'name')?.text;
    return /^\w+$/.test(name ?? '') ? [{ name, type: type ? kids(type)[0]?.text : null, value: type ? null : field(node, 'value'), symbol: true, exported: !/\b(?:private|fileprivate)\b/.test(words(node)) }] : [];
  },
  imports: node => node.type === 'import_declaration' ? [{ path: kids(node).at(-1).text }] : [],
  call(node) {
    if (node.type !== 'call_expression') return null;
    const [fn, suffix] = kids(node); const { args, spread } = argsOf(find(suffix, 'value_arguments'));
    return { fn, receiver: fn.type === 'navigation_expression' ? field(fn, 'target') : null, args: args + every(suffix, 'lambda_literal').length, spread };
  },
  expr(node) {
    switch (node?.type) {
      case 'simple_identifier': return ['n', node.text];
      case 'self_expression': return ['this'];
      case 'super_expression': return ['super'];
      case 'navigation_expression': { const object = swift.expr(field(node, 'target')); const name = find(field(node, 'suffix'), 'simple_identifier')?.text; return object && name ? ['a', object, name] : null; }
      case 'call_expression': { const callee = swift.expr(kids(node)[0]); return callee && ['c', callee]; }
      case 'try_expression': case 'await_expression': case 'postfix_expression': case 'tuple_expression': return swift.expr(kids(node).at(-1));
      default: return null;
    }
  }
};

const cName = node => { for (let at = node; at; at = field(at, 'declarator') ?? kids(at).find(child => /declarator|identifier$/.test(child.type))) if (/identifier$|destructor_name|operator_name/.test(at.type)) return at; return null; };
const cFunction = node => { for (let at = field(node, 'declarator'); at; at = field(at, 'declarator') ?? (at.type === 'reference_declarator' ? kids(at)[0] : null)) if (at.type === 'function_declarator') return at; return null; };
const cTypes = { class_specifier: 'class', struct_specifier: 'struct', enum_specifier: 'enum', union_specifier: 'struct' };
const cpp = {
  scope: 'global', fileLocal: true, include: path => [path],
  pkg: () => null,
  type(node) {
    if (node.type === 'namespace_definition') return named(node) ? { name: named(node).replace(/::/g, '.'), kind: 'namespace', body: field(node, 'body') } : null;
    const kind = cTypes[node.type]; const body = field(node, 'body');
    if (!kind || !body) return null;
    const name = named(node) ?? (node.parent?.type === 'type_definition' ? cName(node.parent)?.text : null);
    return name ? { name: name.replace(/<.*/s, '').replace(/::/g, '.'), kind, bases: kids(find(node, 'base_class_clause')).filter(item => !/access|virtual/.test(item.type)).map(item => ({ name: item.text })), body } : null;
  },
  func(node, owner) {
    const inType = ['class', 'struct'].includes(owner.kind);
    const declaration = inType && (node.type === 'field_declaration' || node.type === 'declaration');
    if (node.type !== 'function_definition' && !declaration) return null;
    const fn = cFunction(node); const id = fn && field(fn, 'declarator');
    if (!id || !/identifier|destructor_name|operator_name/.test(id.type)) return null;
    const parts = id.text.replace(/<[^<>]*>/g, '').split('::').map(part => part.trim()); const name = parts.pop(); const outer = parts.at(-1);
    const list = kids(field(fn, 'parameters')).filter(item => /parameter_declaration$/.test(item.type) && item.text !== 'void');
    const className = outer ?? (inType ? owner.name : null);
    return { name, kind: className ? (name === className ? 'constructor' : declaration ? 'method-signature' : 'method') : 'function', ...(declaration ? { declaration: true } : {}), body: field(node, 'body'), returns: field(node, 'type')?.text, params: list.map(item => ({ name: cName(field(item, 'declarator'))?.text ?? '_', type: field(item, 'type')?.text, optional: item.type === 'optional_parameter_declaration' })), variadic: /\.\.\./.test(field(fn, 'parameters')?.text ?? ''), exported: !every(node, 'storage_class_specifier').some(item => item.text === 'static') || inType, ...(outer ? { ownerType: parts.join('.'), ownerName: [owner.kind === 'namespace' ? owner.qualifiedName : '', ...parts].filter(Boolean).join('.') } : {}) };
  },
  vars(node, owner) {
    if (node.type === 'for_range_loop') { const type = field(node, 'type')?.text; return [{ name: cName(field(node, 'declarator'))?.text, ...(type === 'auto' ? { expr: item(cpp.expr(field(node, 'right'))) } : { type }) }]; }
    if (!['declaration', 'field_declaration'].includes(node.type)) return [];
    const type = field(node, 'type')?.text; const inType = ['class', 'struct'].includes(owner.kind);
    return kids(node).filter(child => /declarator$|^(?:field_)?identifier$/.test(child.type)).flatMap(item => {
      if (inType && cFunction(node)) return [];
      const name = cName(item); const value = item.type === 'init_declarator' ? field(item, 'value') : null;
      return name && /identifier$/.test(name.type) ? [{ name: name.text, type: type === 'auto' ? null : type, value: type === 'auto' ? value : null, symbol: inType }] : [];
    });
  },
  imports: node => node.type === 'preproc_include' && field(node, 'path') ? [{ path: named(node, 'path').slice(1, -1) }] : [],
  call(node) {
    if (node.type === 'new_expression') return { construct: field(node, 'type').text, ...argsOf(field(node, 'arguments')) };
    if (node.type !== 'call_expression') return null;
    const fn = field(node, 'function');
    return { fn, receiver: field(fn, 'argument') ?? field(fn, 'scope'), ...argsOf(field(node, 'arguments')) };
  },
  expr(node, asCallee = false) {
    switch (node?.type) {
      case 'identifier': case 'field_identifier': case 'type_identifier': case 'namespace_identifier': return ['n', node.text];
      case 'this': return ['this'];
      case 'template_function': return cpp.expr(field(node, 'name'), asCallee);
      case 'field_expression': { const object = cpp.expr(field(node, 'argument')); const name = named(node, 'field')?.replace(/<.*/s, ''); return object && name ? ['a', object, name] : null; }
      case 'qualified_identifier': { const parts = node.text.replace(/<[^<>]*>/g, '').split('::').filter(Boolean); if (!parts.every(part => /^\w+$/.test(part))) return null; return parts.slice(1).reduce((object, part) => ['a', object, part], ['n', parts[0]]); }
      case 'call_expression': { const callee = cpp.expr(field(node, 'function'), true); return callee && ['c', callee]; }
      case 'new_expression': return ['t', typeOf(field(node, 'type').text)];
      case 'subscript_expression': return item(cpp.expr(field(node, 'argument')));
      case 'pointer_expression': return cpp.expr(field(node, 'argument'));
      case 'parenthesized_expression': return cpp.expr(kids(node)[0]);
      case 'cast_expression': return ['t', typeOf(field(node, 'type')?.text)];
      default: return null;
    }
  }
};

export { go, java, kotlin, csharp, php, ruby, swift, cpp };
