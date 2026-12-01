module roleUncoveredSend { import roleAdditionCase(acceptOnly = true, coverBeforeSend = true, neverRemove = true).* from "./roleAddition" }
module roleUncoveredSendMutant { import roleAdditionCase(acceptOnly = true, coverBeforeSend = false, neverRemove = true).* from "./roleAddition" }
