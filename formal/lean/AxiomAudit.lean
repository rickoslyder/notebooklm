import Lean
import NotebooklmTables

open Lean

/-!
# Kernel Axiom Audit for NotebooklmTables

Filters project declarations strictly by owning module (`env.getModuleIdxFor?`
mapped through `env.header.moduleNames`), catching BOTH public declarations AND
`_private.*` / root-namespace / foreign-namespace declarations defined inside
any `NotebooklmTables*` module.

Explicitly audits `.axiomInfo`, `.opaqueInfo`, `.thmInfo`, and `.defnInfo`
declarations and fails if ANY declaration introduces a custom axiom, hides a
definition behind `opaque`, or depends on anything outside Lean's three standard
classical foundations (`propext`, `Classical.choice`, `Quot.sound`).
-/

private def allowedStandardTrust : List Name :=
  [`propext, `Classical.choice, `Quot.sound]

private def isCompilerIrStage (name : Name) : Bool :=
  match name with
  | .str _ "_cstage1" => true
  | .str _ "_cstage2" => true
  | _ => false

private def isTargetProjectModule (modName : Name) : Bool :=
  modName == `NotebooklmTables || modName.getRoot == `NotebooklmTables

private def owningProjectModule? (env : Environment) (name : Name) : Option Name :=
  match env.getModuleIdxFor? name with
  | some idx =>
    let i := idx.toNat
    if h : i < env.header.moduleNames.size then
      let modName := env.header.moduleNames[i]
      if isTargetProjectModule modName then some modName else none
    else
      none
  | none => none

#eval show MetaM Unit from do
  let env ← getEnv
  let mut checkedThms := 0
  let mut checkedDefs := 0
  let mut checkedOpaques := 0
  let mut badDecls : List String := []

  for (name, cinfo) in env.constants.fold (init := #[]) (fun acc n c => acc.push (n, c)) do
    match owningProjectModule? env name with
    | some modName =>
      if !isCompilerIrStage name then
        match cinfo with
        | .axiomInfo _ =>
          badDecls := badDecls ++ [s!"Forbidden custom axiom in module {modName}: {name}"]
        | .opaqueInfo _ =>
          checkedOpaques := checkedOpaques + 1
          let used ← Lean.collectAxioms name
          for u in used do
            if !(u ∈ allowedStandardTrust) then
              badDecls := badDecls ++ [s!"Opaque {name} (module {modName}) depends on non-standard assumption {u}"]
          badDecls := badDecls ++ [s!"Forbidden opaque declaration in module {modName}: {name}"]
        | .thmInfo _ =>
          checkedThms := checkedThms + 1
          let used ← Lean.collectAxioms name
          for u in used do
            if !(u ∈ allowedStandardTrust) then
              badDecls := badDecls ++ [s!"Theorem {name} (module {modName}) depends on non-standard assumption {u}"]
        | .defnInfo _ =>
          checkedDefs := checkedDefs + 1
          let used ← Lean.collectAxioms name
          for u in used do
            if !(u ∈ allowedStandardTrust) then
              badDecls := badDecls ++ [s!"Definition {name} (module {modName}) depends on non-standard assumption {u}"]
        | .quotInfo _ | .inductInfo _ | .ctorInfo _ | .recInfo _ =>
          pure ()
    | none => pure ()

  if checkedThms < 20 then
    throwError s!"AxiomAudit expected >= 20 theorems in NotebooklmTables modules, found only {checkedThms}"

  if !badDecls.isEmpty then
    throwError s!"AxiomAudit FAILED:\n{"\n".intercalate badDecls}"

  IO.println s!"AxiomAudit PASSED: {checkedThms} theorems, {checkedDefs} definitions, {checkedOpaques} opaques audited across NotebooklmTables modules, 0 non-standard axioms."
