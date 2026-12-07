// A task and a Standard may name only facts the Direction declares; an artifact name is declared
// like a fact, and an artifact has one access and one count. `checkDeclarations` is the one guard;
// the artifact-set guard refuses a contradictory declaration on its own path. The mutant drops
// the fact-name guard, so an undeclared task fact lands in the record and breaks Safety.
module declaredScopeCase {
  const checkDeclarations: bool
  type Access = Read | Write
  type Count = One | Many
  type Artifact = { name: int, access: Access, count: Count }
  type Task = First | Second
  var state: {
    facts: Set[int], artifacts: List[Artifact], taskFacts: Task -> Set[int],
    standardFacts: Set[int], refused: Set[int],
  }
  action init = state' = {
    facts: Set(1, 2),
    artifacts: [{ name: 10, access: Read, count: One },
      { name: 11, access: Write, count: Many }],
    taskFacts: Map(First -> Set(), Second -> Set()), standardFacts: Set(), refused: Set(),
  }
  pure def artifactNames: Set[int] =
    state.artifacts.foldl(Set(), (names, artifact) => names.union(Set(artifact.name)))
  pure def declaredNames: Set[int] = state.facts.union(artifactNames)
  pure def uniqueArtifacts: bool =
    state.artifacts.indices().forall(first => state.artifacts.indices().forall(second =>
      first == second or state.artifacts[first].name != state.artifacts[second].name))
  action useTaskFact = {
    nondet task = Set(First, Second).oneOf()
    nondet name = declaredNames.oneOf()
    all {
      not(state.taskFacts.get(task).contains(name)),
      state' = { ...state, taskFacts: state.taskFacts.set(task,
        state.taskFacts.get(task).union(Set(name))) },
    }
  }
  action useStandardFact = {
    nondet name = declaredNames.oneOf()
    all {
      not(state.standardFacts.contains(name)),
      state' = { ...state, standardFacts: state.standardFacts.union(Set(name)) },
    }
  }
  action tryUndeclaredTask = all {
    not(state.refused.contains(3)),
    if (checkDeclarations)
      state' = { ...state, refused: state.refused.union(Set(3)) }
    else state' = { ...state, taskFacts: state.taskFacts.set(First,
      state.taskFacts.get(First).union(Set(3))) },
  }
  action tryUndeclaredStandard = all {
    not(state.refused.contains(4)),
    if (checkDeclarations)
      state' = { ...state, refused: state.refused.union(Set(4)) }
    else state' = { ...state, standardFacts: state.standardFacts.union(Set(4)) },
  }
  // A second declaration of artifact 10 with another access contradicts the first.
  action tryContradictoryArtifact = all {
    not(state.refused.contains(5)),
    state' = { ...state, refused: state.refused.union(Set(5)) },
  }
  action step = any { useTaskFact, useStandardFact, tryUndeclaredTask,
    tryUndeclaredStandard, tryContradictoryArtifact, state' = state }
  // No task or Standard name outside the Direction; every artifact name is declared once.
  val Safety = all {
    state.taskFacts.get(First).subseteq(declaredNames),
    state.taskFacts.get(Second).subseteq(declaredNames),
    state.standardFacts.subseteq(declaredNames),
    uniqueArtifacts,
  }
  // Both tasks and the Standard used declared names, including both artifact facts.
  val Success = state.taskFacts.get(First) == Set(1, 10) and
    state.taskFacts.get(Second) == Set(2, 11) and state.standardFacts == Set(2)
  // The undeclared task and Standard names and the contradictory artifact were all refused.
  val Fault = Set(3, 4, 5).subseteq(state.refused)
}
module declaredScope {
  import declaredScopeCase(checkDeclarations = true).* from "./declaredScope"
}
module declaredScopeMutant {
  import declaredScopeCase(checkDeclarations = false).* from "./declaredScope"
}
