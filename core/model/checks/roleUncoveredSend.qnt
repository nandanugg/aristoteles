module roleUncoveredSend { import roleAdditionCase(acceptOnly = true, coverBeforeSend = true).* from "./roleAddition" }
module roleUncoveredSendMutant { import roleAdditionCase(acceptOnly = true, coverBeforeSend = false).* from "./roleAddition" }
