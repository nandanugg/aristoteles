// An assignment, split or contract that would make a task depend on itself is refused when
// proposed, directly (`refuseSelf`) or around a loop (`refuseLoop`) (B30). Without either
// guard the closing proposal is admitted, a task waits on itself, and it can never run.
// The direct claim is `dependencyCycle`; the loop claim is `dependencyLoop`.
module dependencyCycleCase {
  const refuseSelf: bool
  const refuseLoop: bool
  type Task = First | Second | Third
  type Kind = Assignment | Split | Contract
  type Phase = Ready | Done
  type Refusal = Self | Loop
  pure val tasks = Set(First, Second, Third)
  var state: {
    // The task each task waits for before it may run.
    depends: Task -> Set[Task],
    phase: Task -> Phase,
    kinds: Set[Kind],
    refused: Set[Refusal],
  }
  // Whether `from` waits on `to`, directly or through one or two other tasks. Three tasks
  // are modelled, so every loop passes through one of these edges.
  pure def waits(depends: Task -> Set[Task], source: Task, target: Task): bool =
    depends.get(source).contains(target) or
    depends.get(source).exists(mid => depends.get(mid).contains(target)) or
    depends.get(source).exists(first => depends.get(first).exists(second => depends.get(second).contains(target)))
  pure def cyclic(depends: Task -> Set[Task]): bool =
    tasks.exists(task => waits(depends, task, task))
  action init = state' = {
    depends: Map(First -> Set(), Second -> Set(), Third -> Set()),
    phase: Map(First -> Ready, Second -> Ready, Third -> Ready), kinds: Set(), refused: Set(),
  }
  // A proposal adds one edge: `from` will wait for `to` before it runs. A self edge or an
  // edge that closes a loop is refused while its guard holds; the mutant admits it.
  action propose = {
    nondet kind = Set(Assignment, Split, Contract).oneOf()
    nondet from = tasks.oneOf()
    nondet onto = tasks.oneOf()
    val closes = from == onto or waits(state.depends, onto, from)
    val refused = closes and (if (from == onto) refuseSelf else refuseLoop)
    all {
      state.phase.get(from) == Ready,
      from == onto or not(state.depends.get(from).contains(onto)),
      state' = if (refused)
          { ...state, refused: state.refused.union(Set(if (from == onto) Self else Loop)) }
        else
          { ...state, kinds: state.kinds.union(Set(kind)),
            depends: state.depends.set(from, state.depends.get(from).union(Set(onto))) }
    }
  }
  // A task runs only after every task it waits for is Done.
  action perform = {
    nondet task = tasks.oneOf()
    all {
      state.phase.get(task) == Ready,
      state.depends.get(task).forall(prior => state.phase.get(prior) == Done),
      state' = { ...state, phase: state.phase.set(task, Done) },
    }
  }
  action step = any { propose, perform, state' = state }
  // No task ever waits on itself, directly or around a loop.
  val Safety = not(cyclic(state.depends))

  // An assignment, a split and a contract form one acyclic chain, and every task runs.
  val Success = all {
    state.kinds == Set(Assignment, Split, Contract), state.depends.get(First) == Set(Second, Third),
    state.depends.get(Second) == Set(Third),
    state.phase.get(First) == Done and state.phase.get(Second) == Done and
      state.phase.get(Third) == Done,
  }

  // A self edge and a two-task loop were refused, and every task still ran. The model has
  // three tasks; the runtime test also covers a three-part loop.
  val Fault =
    state.refused == Set(Self, Loop) and
    state.phase.get(First) == Done and state.phase.get(Second) == Done and
      state.phase.get(Third) == Done
}
module dependencyCycle { import dependencyCycleCase(refuseSelf = true, refuseLoop = true).* from "./dependencyCycle" }
module dependencyCycleMutant { import dependencyCycleCase(refuseSelf = false, refuseLoop = true).* from "./dependencyCycle" }
