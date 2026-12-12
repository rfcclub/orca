extends GutHookScript

func run():
	var results = GutUtils.ResultExporter.new().get_results_dictionary(gut)
	var f = FileAccess.open(OS.get_environment("ORCA_GUT_REPORT"), FileAccess.WRITE)
	f.store_string(JSON.stringify(results))
	f.close()
