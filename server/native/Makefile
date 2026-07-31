# Builds the planner CLI from the vendored ZombieModeling solver sources.
# Paths mirror ZombieModeling's own Makefile (homebrew boost + eigen).
CXXFLAGS = -std=c++17 -march=native
BOOSTPATH = /opt/homebrew/include/
EIGENPATH = /opt/homebrew/include/eigen3/
INCLUDE = -isystem $(BOOSTPATH) -I $(EIGENPATH) -I .

CPPFILES = solver_cli.cpp \
		   CDiffusionSolver.cpp \
		   CTimeDependentHJBSolver.cpp

solver_cli: $(CPPFILES) CDiffusionSolver.hpp CTimeDependentHJBSolver.hpp CCSVToArray.hpp MemoryAllocations.hpp GlobalConfigurations.hpp
	$(CXX) $(CXXFLAGS) -O3 -o $@ $(CPPFILES) $(INCLUDE)

clean:
	rm -f solver_cli
