import Lean
import NotebooklmTables

open Lean

/-!
# Kernel Axiom Audit for NotebooklmTables

Inspects EVERY `.thmInfo`, `.defnInfo`, and `.axiomInfo` declaration in the
`NotebooklmTables` namespace and fails compilation if ANY declaration introduces
an extra trust assumption or depends on anything outside Lean's three standard
classical foundations (`propext`, `Classical.choice`, `Quot.sound`).
-/

private def allowedStandardTrust : List Name :=
  [`propext, `Classical.choice, `Quot.sound]

private def isCompilerIrStage (name : Name) : Bool :=
  match name with
  | .str _ "_cstage1" => true
  | .str _ "_cstage2" => true
  | _ => false

#eval show MetaM Unit from do
  let env ← getEnv
  let mut checkedThms := 0
  let mut checkedDefs := 0
  let mut badDecls : List String := []

  for (name, cinfo) in env.constants.fold (init := #[]) (fun acc n c => acc.push (n, c)) do
    if name.getRoot == `NotebooklmTables && !isCompilerIrStage name then
      match cinfo with
      | .axiomInfo _ =>
        badDecls := badDecls ++ [s!"Forbidden custom declaration in namespace: {name}"]
      | .thmInfo _ =>
        checkedThms := checkedThms + 1
        let used ← Lean.collectAxioms name
        for u in used do
          if !(u ∈ allowedStandardTrust) then
            badDecls := badDecls ++ [s!"Theorem {name} depends on non-standard assumption {u}"]
      | .defnInfo _ =>
        checkedDefs := checkedDefs + 1
        let used ← Lean.collectAxioms name
        for u in used do
          if !(u ∈ allowedStandardTrust) then
            badDecls := badDecls ++ [s!"Definition {name} depends on non-standard assumption {u}"]
      | _ => pure ()

  if checkedThms < 20 then
    throwError s!"AxiomAudit expected >= 20 theorems in NotebooklmTables, found only {checkedThms}"

  if !badDecls.isEmpty then
    throwError s!"AxiomAudit FAILED:\n{"\n".intercalate badDecls}"

  IO.println s!"AxiomAudit PASSED: {checkedThms} theorems, {checkedDefs} definitions audited, 0 non-standard axioms."
