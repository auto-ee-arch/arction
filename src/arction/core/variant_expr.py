"""Safe recursive-descent AST parser and evaluator for Arction variant expressions.

Supports:
- Boolean operators: `&&`, `||`, `!`, parentheses `(...)`
- Comparisons: `==`, `!=`, `in [...]`
- Literals: `true`, `false`, single/double-quoted strings
- Identifiers: declared FeatureFlag names
- Shorthand lists: `["all"]`, `["flagship_ev", "has_matrix_led"]`
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from typing import Literal

from arction.schema.common import VariantSpec
from arction.schema.variants import FeatureFlag, VehicleVariant

# ---------------------------------------------------------------------------
# Lexer
# ---------------------------------------------------------------------------

TokenKind = Literal[
    "IDENT",
    "STRING",
    "BOOL",
    "AND",
    "OR",
    "NOT",
    "EQ",
    "NEQ",
    "IN",
    "LPAREN",
    "RPAREN",
    "LBRACKET",
    "RBRACKET",
    "COMMA",
    "EOF",
]


@dataclass(frozen=True)
class Token:
    kind: TokenKind
    value: str
    pos: int


class VariantExprError(ValueError):
    """Raised when a variant expression has syntax or type errors."""


def _tokenize(text: str) -> list[Token]:
    tokens: list[Token] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch.isspace():
            i += 1
            continue
        if text.startswith("&&", i):
            tokens.append(Token("AND", "&&", i))
            i += 2
            continue
        if text.startswith("||", i):
            tokens.append(Token("OR", "||", i))
            i += 2
            continue
        if text.startswith("==", i):
            tokens.append(Token("EQ", "==", i))
            i += 2
            continue
        if text.startswith("!=", i):
            tokens.append(Token("NEQ", "!=", i))
            i += 2
            continue
        if ch == "!":
            tokens.append(Token("NOT", "!", i))
            i += 1
            continue
        if ch == "(":
            tokens.append(Token("LPAREN", "(", i))
            i += 1
            continue
        if ch == ")":
            tokens.append(Token("RPAREN", ")", i))
            i += 1
            continue
        if ch == "[":
            tokens.append(Token("LBRACKET", "[", i))
            i += 1
            continue
        if ch == "]":
            tokens.append(Token("RBRACKET", "]", i))
            i += 1
            continue
        if ch == ",":
            tokens.append(Token("COMMA", ",", i))
            i += 1
            continue
        if ch in {"'", '"'}:
            quote = ch
            start = i
            i += 1
            buf: list[str] = []
            while i < n and text[i] != quote:
                if text[i] == "\\" and i + 1 < n:
                    i += 1
                buf.append(text[i])
                i += 1
            if i >= n or text[i] != quote:
                raise VariantExprError(f"Unterminated string literal at position {start}")
            i += 1
            tokens.append(Token("STRING", "".join(buf), start))
            continue
        if ch.isalpha() or ch == "_":
            start = i
            while i < n and (text[i].isalnum() or text[i] == "_"):
                i += 1
            word = text[start:i]
            if word in {"true", "false"}:
                tokens.append(Token("BOOL", word, start))
            elif word == "in":
                tokens.append(Token("IN", word, start))
            else:
                tokens.append(Token("IDENT", word, start))
            continue
        raise VariantExprError(f"Unexpected character {ch!r} at position {i} in {text!r}")

    tokens.append(Token("EOF", "", n))
    return tokens


# ---------------------------------------------------------------------------
# AST Nodes
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BoolLit:
    value: bool


@dataclass(frozen=True)
class StrLit:
    value: str


@dataclass(frozen=True)
class IdentExpr:
    name: str


@dataclass(frozen=True)
class NotExpr:
    operand: ExprNode


@dataclass(frozen=True)
class BinOpExpr:
    op: Literal["&&", "||"]
    left: ExprNode
    right: ExprNode


@dataclass(frozen=True)
class CompareExpr:
    op: Literal["==", "!="]
    left: ExprNode
    right: ExprNode


@dataclass(frozen=True)
class InExpr:
    target: IdentExpr
    choices: tuple[StrLit | BoolLit, ...]


ExprNode = BoolLit | StrLit | IdentExpr | NotExpr | BinOpExpr | CompareExpr | InExpr


# ---------------------------------------------------------------------------
# Recursive-Descent Parser
# ---------------------------------------------------------------------------


_MAX_DEPTH = 64
RESERVED_VARIANT_KEYWORDS: frozenset[str] = frozenset({"all", "true", "false", "in"})


class _Parser:
    def __init__(self, tokens: list[Token]) -> None:
        self._tokens = tokens
        self._pos = 0
        self._depth = 0

    def _enter(self) -> None:
        self._depth += 1
        if self._depth > _MAX_DEPTH:
            raise VariantExprError(
                f"Variant expression exceeds maximum nesting depth ({_MAX_DEPTH})"
            )

    def _exit(self) -> None:
        self._depth -= 1

    def _peek(self) -> Token:
        return self._tokens[self._pos]

    def _advance(self) -> Token:
        tok = self._tokens[self._pos]
        self._pos += 1
        return tok

    def _expect(self, kind: TokenKind) -> Token:
        tok = self._peek()
        if tok.kind != kind:
            raise VariantExprError(
                f"Expected {kind} but got {tok.kind} ({tok.value!r}) at position {tok.pos}"
            )
        return self._advance()

    def parse(self) -> ExprNode:
        node = self._parse_or()
        if self._peek().kind != "EOF":
            tok = self._peek()
            raise VariantExprError(
                f"Unexpected trailing token {tok.value!r} at position {tok.pos}"
            )
        return node

    def _parse_or(self) -> ExprNode:
        node = self._parse_and()
        while self._peek().kind == "OR":
            self._advance()
            rhs = self._parse_and()
            node = BinOpExpr("||", node, rhs)
        return node

    def _parse_and(self) -> ExprNode:
        node = self._parse_comparison()
        while self._peek().kind == "AND":
            self._advance()
            rhs = self._parse_comparison()
            node = BinOpExpr("&&", node, rhs)
        return node

    def _parse_comparison(self) -> ExprNode:
        left = self._parse_not()
        tok = self._peek()
        if tok.kind in {"EQ", "NEQ"}:
            op_tok = self._advance()
            right = self._parse_not()
            op: Literal["==", "!="] = "==" if op_tok.kind == "EQ" else "!="
            return CompareExpr(op, left, right)
        if tok.kind == "IN":
            if not isinstance(left, IdentExpr):
                raise VariantExprError(
                    f"Left side of 'in' must be a feature identifier at position {tok.pos}"
                )
            self._advance()
            self._expect("LBRACKET")
            items: list[StrLit | BoolLit] = []
            if self._peek().kind != "RBRACKET":
                while True:
                    elem = self._parse_literal()
                    items.append(elem)
                    if self._peek().kind == "COMMA":
                        self._advance()
                        continue
                    break
            self._expect("RBRACKET")
            if not items:
                raise VariantExprError(f"Empty list in 'in [...]' expression at position {tok.pos}")
            return InExpr(left, tuple(items))
        return left

    def _parse_not(self) -> ExprNode:
        if self._peek().kind == "NOT":
            self._advance()
            self._enter()
            try:
                return NotExpr(self._parse_not())
            finally:
                self._exit()
        return self._parse_primary()

    def _parse_literal(self) -> StrLit | BoolLit:
        tok = self._peek()
        if tok.kind == "STRING":
            self._advance()
            return StrLit(tok.value)
        if tok.kind == "BOOL":
            self._advance()
            return BoolLit(tok.value == "true")
        raise VariantExprError(
            f"Expected string or boolean literal, got {tok.kind} ({tok.value!r}) "
            f"at position {tok.pos}"
        )

    def _parse_primary(self) -> ExprNode:
        tok = self._peek()
        if tok.kind == "LPAREN":
            self._advance()
            self._enter()
            try:
                inner = self._parse_or()
            finally:
                self._exit()
            self._expect("RPAREN")
            return inner
        if tok.kind == "IDENT":
            self._advance()
            if tok.value == "all":
                return BoolLit(True)
            return IdentExpr(tok.value)
        if tok.kind == "STRING":
            self._advance()
            return StrLit(tok.value)
        if tok.kind == "BOOL":
            self._advance()
            return BoolLit(tok.value == "true")
        raise VariantExprError(
            f"Unexpected token {tok.kind} ({tok.value!r}) at position {tok.pos}"
        )


@lru_cache(maxsize=2048)
def parse_variant_expr(expr: str) -> ExprNode:
    """Parse a variant expression string into a validated AST."""
    stripped = expr.strip()
    if not stripped:
        raise VariantExprError("Variant expression must not be empty")
    if stripped == "all":
        return BoolLit(True)
    tokens = _tokenize(stripped)
    return _Parser(tokens).parse()


# ---------------------------------------------------------------------------
# Static Validation & Evaluation
# ---------------------------------------------------------------------------


def _validate_ast(
    node: ExprNode,
    features: dict[str, FeatureFlag],
    variants: dict[str, VehicleVariant],
    errors: list[str],
    *,
    expect_bool: bool = True,
) -> Literal["bool", "enum", "string", "unknown"]:
    if isinstance(node, BoolLit):
        return "bool"

    if isinstance(node, StrLit):
        if expect_bool:
            errors.append(
                f"Bare string literal {node.value!r} cannot be used as a boolean expression"
            )
        return "string"

    if isinstance(node, IdentExpr):
        if node.name in variants and node.name not in features:
            return "bool"
        flag = features.get(node.name)
        if flag is None:
            errors.append(
                f"Undeclared feature flag or variant identifier '{node.name}' in variant expression"
            )
            return "unknown"
        if expect_bool and flag.type != "bool":
            errors.append(
                f"Enum feature flag '{flag.id}' cannot be used as a bare boolean; "
                f"use '{flag.id} == ...' or '{flag.id} in [...]'"
            )
        return "bool" if flag.type == "bool" else "enum"

    if isinstance(node, NotExpr):
        _validate_ast(node.operand, features, variants, errors, expect_bool=True)
        return "bool"

    if isinstance(node, BinOpExpr):
        _validate_ast(node.left, features, variants, errors, expect_bool=True)
        _validate_ast(node.right, features, variants, errors, expect_bool=True)
        return "bool"

    if isinstance(node, CompareExpr):
        before_count = len(errors)
        left_type = _validate_ast(node.left, features, variants, errors, expect_bool=False)
        right_type = _validate_ast(node.right, features, variants, errors, expect_bool=False)
        if "unknown" in {left_type, right_type}:
            return "bool"
        _check_compare_pair(node.left, node.right, features, errors)
        _check_compare_pair(node.right, node.left, features, errors)
        if len(errors) == before_count and (
            (left_type == "bool" and right_type in {"string", "enum"})
            or (right_type == "bool" and left_type in {"string", "enum"})
        ):
            errors.append(
                f"Cannot compare a {left_type} expression to a {right_type} expression"
            )
        return "bool"

    if isinstance(node, InExpr):
        flag = features.get(node.target.name)
        if flag is None:
            errors.append(
                f"Undeclared feature flag '{node.target.name}' in 'in [...]' expression"
            )
            return "bool"
        for choice in node.choices:
            if flag.type == "enum":
                if not isinstance(choice, StrLit):
                    errors.append(
                        f"Enum feature '{flag.id}' compared with non-string "
                        f"literal {choice.value!r}"
                    )
                elif flag.values is not None and choice.value not in flag.values:
                    errors.append(
                        f"Invalid enum value {choice.value!r} for feature '{flag.id}' "
                        f"(allowed: {flag.values})"
                    )
            else:
                if not isinstance(choice, BoolLit):
                    errors.append(
                        f"Boolean feature '{flag.id}' compared with non-bool literal "
                        f"{choice.value!r}"
                    )
        return "bool"

    return "bool"


def _check_compare_pair(
    ident_side: ExprNode,
    lit_side: ExprNode,
    features: dict[str, FeatureFlag],
    errors: list[str],
) -> None:
    if not isinstance(ident_side, IdentExpr):
        return
    flag = features.get(ident_side.name)
    if flag is None:
        return
    if flag.type == "enum" and isinstance(lit_side, StrLit):
        if flag.values is not None and lit_side.value not in flag.values:
            errors.append(
                f"Invalid enum value {lit_side.value!r} for feature '{flag.id}' "
                f"(allowed: {flag.values})"
            )
    elif flag.type == "enum" and isinstance(lit_side, BoolLit):
        errors.append(f"Enum feature '{flag.id}' cannot be compared to boolean {lit_side.value!r}")
    elif flag.type == "bool" and isinstance(lit_side, StrLit):
        errors.append(
            f"Boolean feature '{flag.id}' cannot be compared to string {lit_side.value!r}"
        )


def validate_variant_spec(
    spec: VariantSpec | None,
    features: dict[str, FeatureFlag],
    variants: dict[str, VehicleVariant],
) -> list[str]:
    """Validate a VariantSpec (shorthand list or expression string), returning error messages."""
    if spec is None:
        return []

    if isinstance(spec, list):
        if not spec:
            return ["variants list must not be empty"]
        valid_tokens: set[str] = {"all"}
        valid_tokens.update(variants.keys())
        valid_tokens.update(fid for fid, flag in features.items() if flag.type == "bool")
        errs: list[str] = []
        for token in spec:
            if token not in valid_tokens:
                errs.append(
                    f"references unknown variant/flag '{token}' in variants list "
                    "(must be 'all', a declared VehicleVariant.id, or a bool FeatureFlag.id)"
                )
        return errs

    try:
        ast = parse_variant_expr(spec)
    except VariantExprError as exc:
        return [f"invalid variant expression {spec!r}: {exc}"]

    errs = []
    _validate_ast(ast, features, variants, errs, expect_bool=True)
    return errs


def resolve_feature_values(
    variant: VehicleVariant,
    features: dict[str, FeatureFlag],
) -> dict[str, bool | str]:
    """Resolve effective feature flag values for a variant (applying flag defaults)."""
    resolved: dict[str, bool | str] = {fid: flag.default for fid, flag in features.items()}
    resolved.update(variant.features)
    return resolved


def resolve_inherited_variant(
    variant_id: str,
    variants: dict[str, VehicleVariant],
) -> VehicleVariant:
    """Return the variant with feature bindings inherited along its ``extends`` chain.

    Parents are applied first and each child overrides only the keys it lists (ADR 0043).
    Unknown or circular parents stop the walk (graph build reports ``GRAPH-VAR-CYCLE``).
    """
    variant = variants[variant_id]
    if variant.extends is None:
        return variant
    lineage: list[VehicleVariant] = [variant]
    seen = {variant.id}
    cur: str | None = variant.extends
    while cur is not None and cur in variants and cur not in seen:
        seen.add(cur)
        lineage.append(variants[cur])
        cur = variants[cur].extends
    merged: dict[str, bool | str] = {}
    for ancestor in reversed(lineage):
        merged.update(ancestor.features)
    return variant.model_copy(update={"features": merged})


def _eval_ast(
    node: ExprNode,
    variant_id: str,
    env: dict[str, bool | str],
) -> bool | str:
    if isinstance(node, BoolLit):
        return node.value
    if isinstance(node, StrLit):
        return node.value
    if isinstance(node, IdentExpr):
        if node.name in env:
            return env[node.name]
        return node.name == variant_id
    if isinstance(node, NotExpr):
        return not bool(_eval_ast(node.operand, variant_id, env))
    if isinstance(node, BinOpExpr):
        if node.op == "&&":
            return bool(_eval_ast(node.left, variant_id, env)) and bool(
                _eval_ast(node.right, variant_id, env)
            )
        return bool(_eval_ast(node.left, variant_id, env)) or bool(
            _eval_ast(node.right, variant_id, env)
        )
    if isinstance(node, CompareExpr):
        lhs = _eval_ast(node.left, variant_id, env)
        rhs = _eval_ast(node.right, variant_id, env)
        return (lhs == rhs) if node.op == "==" else (lhs != rhs)
    if isinstance(node, InExpr):
        target_val = _eval_ast(node.target, variant_id, env)
        return any(target_val == choice.value for choice in node.choices)
    raise VariantExprError(f"Unsupported AST node: {node!r}")


def evaluate_variant_spec(
    spec: VariantSpec | None,
    variant: VehicleVariant,
    features: dict[str, FeatureFlag],
    *,
    env: dict[str, bool | str] | None = None,
) -> bool:
    """Evaluate whether an entity with `spec` is active for `variant`."""
    if spec is None:
        return True
    resolved_env = env if env is not None else resolve_feature_values(variant, features)
    if isinstance(spec, list):
        for token in spec:
            if token == "all" or token == variant.id:
                return True
            if token in resolved_env and resolved_env[token] is True:
                return True
        return False
    ast = parse_variant_expr(spec)
    return bool(_eval_ast(ast, variant.id, resolved_env))
