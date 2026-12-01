import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { showConfig } from "./common"

export default Runtime.handler(Commands.commands.config.commands.show, showConfig)
