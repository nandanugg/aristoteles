module roleNeverDeleted { import roleAdditionCase(acceptOnly = true, coverBeforeSend = true, neverRemove = true).* from "./roleAddition" }
module roleNeverDeletedMutant { import roleAdditionCase(acceptOnly = true, coverBeforeSend = true, neverRemove = false).* from "./roleAddition" }
